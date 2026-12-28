import { planInitialSync } from "@codesync/shared";
import { MemoryDocumentStore, startSyncServer } from "@codesync/sync-server";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectClient,
  waitFor,
  waitForSync,
  waitForText,
  type TestClient
} from "./helpers.js";

describe("CodeSync synchronization server", () => {
  let closeServer: (() => Promise<void>) | undefined;
  const clients: TestClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  async function start() {
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store: new MemoryDocumentStore()
    });
    closeServer = () => server.close();
    return server;
  }

  function track(client: TestClient): TestClient {
    clients.push(client);
    return client;
  }

  it("serves a health endpoint", async () => {
    const server = await start();
    const response = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(response.ok).toBe(true);
    const body = (await response.json()) as {
      ok: boolean;
      persistence: string;
    };
    expect(body.ok).toBe(true);
    expect(body.persistence).toBe("memory");
  });

  it("synchronizes concurrent edits until both clients converge", async () => {
    const server = await start();
    const room = "cs-concurrent";
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "hello world");

    const bob = track(connectClient(server.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "hello world");

    alice.ydoc.transact(() => {
      alice.ytext.insert(0, "A:");
    });
    bob.ydoc.transact(() => {
      bob.ytext.insert(bob.ytext.length, ":B");
    });

    await waitFor(
      () =>
        alice.ytext.toString() === bob.ytext.toString() &&
        alice.ytext.toString().includes("A:") &&
        alice.ytext.toString().includes(":B")
    );
    expect(alice.ytext.toString()).toBe(bob.ytext.toString());
    expect(alice.ytext.toString()).toBe("A:hello world:B");
  });

  it("keeps a connected client working after the other disconnects", async () => {
    const server = await start();
    const room = "cs-disconnect";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    alice.ytext.insert(0, "start");
    await waitForText(bob.ytext, "start");

    alice.destroy();
    clients.splice(clients.indexOf(alice), 1);
    await waitFor(
      () => server.getRoom(room)?.connectionCount === 1,
      8_000,
      "Timed out waiting for Alice to disconnect from the server"
    );

    bob.ytext.insert(bob.ytext.length, " + bob");
    await waitFor(() => bob.ytext.toString() === "start + bob");
    expect(bob.ytext.toString()).toBe("start + bob");
    expect(server.getRoom(room)?.connectionCount).toBe(1);
  });

  it("does not let a late joiner overwrite newer shared state", async () => {
    const server = await start();
    const room = "cs-stale-join";
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "shared-latest");
    await waitFor(() => alice.ytext.toString() === "shared-latest");

    const bob = track(connectClient(server.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "shared-latest");

    const plan = planInitialSync(bob.ytext.toString(), "stale-local");
    expect(plan).toBe("apply-shared");
    expect(bob.ytext.toString()).toBe("shared-latest");
    expect(alice.ytext.toString()).toBe("shared-latest");
  });

  it("restores shared state to a reconnecting client from the in-memory server", async () => {
    const server = await start();
    const room = "cs-reconnect";
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "v1");

    const bob = track(connectClient(server.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "v1");

    alice.destroy();
    clients.splice(clients.indexOf(alice), 1);

    bob.ytext.insert(bob.ytext.length, "v2");
    await waitFor(() => bob.ytext.toString() === "v1v2");

    const aliceAgain = track(connectClient(server.url, room));
    await waitForSync(aliceAgain.provider);
    await waitForText(aliceAgain.ytext, "v1v2");
    expect(aliceAgain.ytext.toString()).toBe(bob.ytext.toString());
  });

  it("synchronizes rapid consecutive inserts", async () => {
    const server = await start();
    const room = "cs-rapid";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    for (let i = 0; i < 20; i += 1) {
      alice.ytext.insert(alice.ytext.length, `${i}`);
    }

    await waitForText(bob.ytext, alice.ytext.toString());
    expect(bob.ytext.toString()).toBe(alice.ytext.toString());
    expect(alice.ytext.toString()).toBe("012345678910111213141516171819");
  });

  it("synchronizes multiline insertions and deletions", async () => {
    const server = await start();
    const room = "cs-multiline";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    alice.ytext.insert(0, "function main() {\n  return 1;\n}\n");
    await waitForText(bob.ytext, "function main() {\n  return 1;\n}\n");

    bob.ydoc.transact(() => {
      bob.ytext.delete(18, 12);
      bob.ytext.insert(18, "  return 2;\n");
    });

    await waitForText(alice.ytext, "function main() {\n  return 2;\n}\n");
    expect(alice.ytext.toString()).toBe(bob.ytext.toString());
  });

  it("converges after an undo-shaped inverse edit", async () => {
    const server = await start();
    const room = "cs-undo";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    alice.ytext.insert(0, "abc");
    await waitForText(bob.ytext, "abc");
    alice.ytext.insert(3, "XYZ");
    await waitForText(bob.ytext, "abcXYZ");
    alice.ytext.delete(3, 3);
    await waitForText(bob.ytext, "abc");
    expect(alice.ytext.toString()).toBe("abc");
  });

  it("replaces selected text on both clients", async () => {
    const server = await start();
    const room = "cs-replace";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    alice.ytext.insert(0, "hello world");
    await waitForText(bob.ytext, "hello world");
    alice.ydoc.transact(() => {
      alice.ytext.delete(6, 5);
      alice.ytext.insert(6, "there");
    });
    await waitForText(bob.ytext, "hello there");
    expect(alice.ytext.toString()).toBe("hello there");
  });

  it("merges overlapping inserts at the same position consistently", async () => {
    const server = await start();
    const room = "cs-overlap";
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
    expect(alice.ytext.toString()).toBe(bob.ytext.toString());
    expect(["baseAB", "baseBA"]).toContain(alice.ytext.toString());
  });
});
