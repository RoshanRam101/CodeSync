import { loadRuntimeConfig, normalizeSyncServerUrl } from "@codesync/shared";
import {
  MemoryDocumentStore,
  PostgresDocumentStore,
  startSyncServer,
  type DocumentStore
} from "@codesync/sync-server";
import { afterEach, describe, expect, it } from "vitest";
import { connectClient, waitForSync, type TestClient } from "./helpers.js";

describe("production configuration and probes", () => {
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

  it("keeps local development websocket defaults", () => {
    const result = loadRuntimeConfig({
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: "1234"
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.config.host).toBe("127.0.0.1");
    expect(result.config.port).toBe(1234);
    expect(result.config.advertisedWsUrl).toBe("ws://127.0.0.1:1234");
    expect(normalizeSyncServerUrl("ws://127.0.0.1:1234").ok).toBe(true);
  });

  it("rejects missing production database configuration", () => {
    const result = loadRuntimeConfig({ NODE_ENV: "production" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.some((item) => item.includes("DATABASE_URL"))).toBe(
      true
    );
  });

  it("serves health and readiness without leaking room identities", async () => {
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store: new MemoryDocumentStore(),
      environment: "development"
    });
    closeServer = () => server.close();
    const alice = connectClient(server.url, "cs-health-room");
    clients.push(alice);
    await waitForSync(alice.provider);

    const health = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(health.ok).toBe(true);
    const healthBody = (await health.json()) as Record<string, unknown>;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.persistence).toBe("memory");
    expect(healthBody.database).toBe("connected");
    expect(healthBody.rooms).toBeUndefined();
    expect(JSON.stringify(healthBody)).not.toContain("cs-health-room");

    const ready = await fetch(`http://127.0.0.1:${server.port}/ready`);
    expect(ready.ok).toBe(true);
    const readyBody = (await ready.json()) as { status: string };
    expect(readyBody.status).toBe("ready");
  });

  it("reports unreadiness when the database ping fails", async () => {
    const inner = new MemoryDocumentStore();
    let fail = false;
    const store: DocumentStore = {
      kind: "postgres",
      load: (id) => inner.load(id),
      save: (id, state, preview, kind) => inner.save(id, state, preview, kind),
      loadAccess: (id) => inner.loadAccess(id),
      saveAccess: (id, record) => inner.saveAccess(id, record),
      ping: async () => {
        if (fail) {
          throw new Error("database down");
        }
      },
      close: () => inner.close()
    };
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => server.close();
    fail = true;
    const ready = await fetch(`http://127.0.0.1:${server.port}/ready`);
    expect(ready.status).toBe(503);
    const body = (await ready.json()) as { ok: boolean; database: string };
    expect(body.ok).toBe(false);
    expect(body.database).toBe("unavailable");
  });

  it("stops serving after graceful shutdown", async () => {
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store: new MemoryDocumentStore()
    });
    const port = server.port;
    expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);
    await server.close();
    closeServer = undefined;
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it("fails closed when PostgreSQL is unreachable", async () => {
    await expect(
      PostgresDocumentStore.connect(
        "postgres://codesync:codesync@127.0.0.1:1/codesync",
        { retries: 0, retryDelayMs: 10 }
      )
    ).rejects.toThrow(/PostgreSQL is unavailable/);
  });
});
