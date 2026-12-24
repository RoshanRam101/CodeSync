import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  colorForCollaborator,
  encodeCursor,
  listCollaborators,
  planInitialSync,
  YTEXT_FIELD
} from "@codesync/shared";
import {
  MemoryDocumentStore,
  PostgresDocumentStore,
  startSyncServer,
  type DocumentStore,
  type SyncServer
} from "@codesync/sync-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  connectClient,
  waitFor,
  waitForSync,
  waitForText,
  type TestClient
} from "./helpers.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const TEST_DATABASE_URL =
  process.env.CODESYNC_TEST_DATABASE_URL ??
  "postgres://codesync:codesync@127.0.0.1:5432/codesync";

class FailingDocumentStore implements DocumentStore {
  readonly kind = "memory" as const;
  saveCalls = 0;

  async load(): Promise<Uint8Array | null> {
    return null;
  }

  async save(): Promise<void> {
    this.saveCalls += 1;
    throw new Error("forced persist failure");
  }

  async ping(): Promise<void> {
    return;
  }

  async close(): Promise<void> {
    return;
  }
}

class DelayedMemoryStore extends MemoryDocumentStore {
  constructor(private readonly delayMs: number) {
    super();
  }

  override async save(
    sessionId: string,
    state: Uint8Array,
    contentPreview: string
  ): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    await super.save(sessionId, state, contentPreview);
  }
}

describe("PostgreSQL persistence", () => {
  let store: PostgresDocumentStore;
  let closeServer: (() => Promise<void>) | undefined;
  const clients: TestClient[] = [];

  beforeAll(async () => {
    await startDockerPostgres();
    store = await PostgresDocumentStore.connect(TEST_DATABASE_URL);
  }, 60_000);

  afterAll(async () => {
    await store?.close();
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  async function start(customStore: DocumentStore = store): Promise<SyncServer> {
    const server = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store: customStore
    });
    closeServer = () => server.close();
    return server;
  }

  function track(client: TestClient): TestClient {
    clients.push(client);
    return client;
  }

  function sessionId(label: string): string {
    return `cs-${label}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function waitUntilPersisted(
    server: SyncServer,
    room: string,
    expected: string
  ): Promise<void> {
    await waitFor(
      () =>
        server.getRoom(room)?.doc.getText(YTEXT_FIELD).toString() === expected,
      8_000,
      `Timed out waiting for server room ${room} to contain ${JSON.stringify(expected)}`
    );
    await server.getRoom(room)?.waitForIdle();
  }

  it("reports postgres health when the database is connected", async () => {
    const server = await start();
    const response = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(response.ok).toBe(true);
    const body = (await response.json()) as {
      ok: boolean;
      persistence: string;
      database: string;
    };
    expect(body.ok).toBe(true);
    expect(body.persistence).toBe("postgres");
    expect(body.database).toBe("connected");
  });

  it("persists a new session and restores it after a server restart", async () => {
    const room = sessionId("restart");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "durable-hello");
    await waitUntilPersisted(server, room, "durable-hello");

    const snapshot = await store.load(room);
    expect(snapshot).not.toBeNull();
    expect(snapshot && snapshot.byteLength).toBeGreaterThan(0);

    alice.destroy();
    clients.splice(clients.indexOf(alice), 1);
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "durable-hello");
    expect(planInitialSync(bob.ytext.toString(), "stale-local")).toBe(
      "apply-shared"
    );
  });

  it("recovers after every client disconnects", async () => {
    const room = sessionId("empty-room");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "still-here");
    await waitUntilPersisted(server, room, "still-here");
    alice.destroy();
    clients.length = 0;
    await waitFor(() => server.getRoom(room)?.connectionCount === 0);

    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "still-here");
  });

  it("preserves CRDT merge results, not last-write-wins text snapshots", async () => {
    const room = sessionId("crdt");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "base");
    await waitForText(bob.ytext, "base");
    alice.ydoc.transact(() => {
      alice.ytext.insert(4, "A");
    });
    bob.ydoc.transact(() => {
      bob.ytext.insert(4, "B");
    });
    await waitFor(
      () =>
        alice.ytext.toString() === bob.ytext.toString() &&
        alice.ytext.toString().includes("A") &&
        alice.ytext.toString().includes("B")
    );
    const merged = alice.ytext.toString();
    await waitUntilPersisted(server, room, merged);
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const carol = track(connectClient(restarted.url, room));
    await waitForSync(carol.provider);
    await waitForText(carol.ytext, merged);
    expect(["baseAB", "baseBA"]).toContain(carol.ytext.toString());
  });

  it("does not let stale local text overwrite restored shared state", async () => {
    const room = sessionId("stale");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "shared-latest");
    await waitUntilPersisted(server, room, "shared-latest");
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "shared-latest");
    expect(planInitialSync(bob.ytext.toString(), "old-file-contents")).toBe(
      "apply-shared"
    );
    expect(bob.ytext.toString()).toBe("shared-latest");
  });

  it("clears ephemeral awareness on restart while preserving the document", async () => {
    const room = sessionId("aw-restart");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "keep-me");
    alice.provider.awareness.setLocalStateField("user", {
      name: "Roshan",
      color: colorForCollaborator("Roshan", alice.provider.awareness.clientID)
    });
    alice.provider.awareness.setLocalStateField(
      "cursor",
      encodeCursor(alice.ytext, 0, 3)
    );
    await waitUntilPersisted(server, room, "keep-me");
    expect(server.getRoom(room)?.awareness.getStates().size).toBeGreaterThan(0);
    alice.destroy();
    clients.length = 0;
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "keep-me");
    const snapshot = await store.load(room);
    expect(snapshot).not.toBeNull();
    const restored = new Y.Doc();
    if (snapshot) {
      Y.applyUpdate(restored, snapshot);
    }
    expect(restored.getText(YTEXT_FIELD).toString()).toBe("keep-me");
    expect(
      listCollaborators(bob.provider.awareness.getStates(), bob.ydoc, {
        excludeClientId: bob.provider.awareness.clientID
      })
    ).toEqual([]);
    expect(restarted.getRoom(room)?.awareness.getStates().size ?? 0).toBeLessThanOrEqual(
      1
    );
  });

  it("merges genuine offline Yjs edits after reconnecting the same document", async () => {
    const room = sessionId("offline");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "online");
    await waitForText(bob.ytext, "online");

    alice.provider.disconnect();
    alice.ytext.insert(alice.ytext.length, "+offline");
    expect(alice.ytext.toString()).toBe("online+offline");
    expect(bob.ytext.toString()).toBe("online");

    alice.provider.connect();
    await waitForSync(alice.provider);
    await waitForText(bob.ytext, "online+offline");
    expect(alice.ytext.toString()).toBe("online+offline");
  });

  it("does not broadcast an update when persistence fails", async () => {
    const failing = new FailingDocumentStore();
    const server = await start(failing);
    const room = sessionId("fail");
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    alice.ytext.insert(0, "should-not-replicate");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(failing.saveCalls).toBeGreaterThan(0);
    expect(bob.ytext.toString()).toBe("");
  });

  it("fails clearly when PostgreSQL is unreachable", async () => {
    await expect(
      PostgresDocumentStore.connect(
        "postgres://codesync:codesync@127.0.0.1:1/codesync"
      )
    ).rejects.toThrow(/PostgreSQL is unavailable/);
  });

  it("persists rapid consecutive updates", async () => {
    const room = sessionId("rapid");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    for (let i = 0; i < 15; i += 1) {
      alice.ytext.insert(alice.ytext.length, `${i}`);
    }
    await waitUntilPersisted(server, room, "01234567891011121314");
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "01234567891011121314");
  });

  it("keeps independent sessions isolated", async () => {
    const roomA = sessionId("iso-a");
    const roomB = sessionId("iso-b");
    const server = await start();
    const alice = track(connectClient(server.url, roomA));
    const bob = track(connectClient(server.url, roomB));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "alpha");
    bob.ytext.insert(0, "beta");
    await waitUntilPersisted(server, roomA, "alpha");
    await waitUntilPersisted(server, roomB, "beta");
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const alice2 = track(connectClient(restarted.url, roomA));
    const bob2 = track(connectClient(restarted.url, roomB));
    await waitForSync(alice2.provider);
    await waitForSync(bob2.provider);
    await waitForText(alice2.ytext, "alpha");
    await waitForText(bob2.ytext, "beta");
  });

  it("flushes pending writes before shutdown", async () => {
    const delayed = new DelayedMemoryStore(80);
    const room = sessionId("flush");
    const server = await start(delayed);
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "flushed");
    await waitFor(
      () => server.getRoom(room)?.doc.getText(YTEXT_FIELD).toString() === "flushed"
    );
    await server.close();
    closeServer = undefined;

    const restored = new Y.Doc();
    const snapshot = await delayed.load(room);
    expect(snapshot).not.toBeNull();
    if (snapshot) {
      Y.applyUpdate(restored, snapshot);
    }
    expect(restored.getText(YTEXT_FIELD).toString()).toBe("flushed");
    await delayed.close();
  });
});

async function startDockerPostgres(): Promise<void> {
  try {
    await execFileAsync("docker", ["compose", "up", "-d", "postgres"], {
      cwd: repoRoot
    });
  } catch (error) {
    throw new Error(
      `Could not start PostgreSQL with Docker Compose. ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const started = Date.now();
  while (Date.now() - started < 45_000) {
    try {
      const probe = await PostgresDocumentStore.connect(TEST_DATABASE_URL);
      await probe.close();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error("PostgreSQL did not become ready in time");
}
