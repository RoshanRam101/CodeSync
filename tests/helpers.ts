import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { YTEXT_FIELD } from "@codesync/shared";
import { PostgresDocumentStore } from "@codesync/sync-server";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";

const execFileAsync = promisify(execFile);

export interface TestClient {
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: WebsocketProvider;
  destroy(): void;
}

export function connectClient(
  serverUrl: string,
  roomName: string,
  existing?: { ydoc: Y.Doc; ytext: Y.Text }
): TestClient {
  const ydoc = existing?.ydoc ?? new Y.Doc();
  const ytext = existing?.ytext ?? ydoc.getText(YTEXT_FIELD);
  const provider = new WebsocketProvider(serverUrl, roomName, ydoc, {
    WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    disableBc: true,
    connect: true
  });

  return {
    ydoc,
    ytext,
    provider,
    destroy() {
      provider.destroy();
      ydoc.destroy();
    }
  };
}

export function waitForSync(
  provider: WebsocketProvider,
  timeoutMs = 8_000
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (provider.synced) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      provider.off("sync", onSync);
      reject(new Error(`Timed out waiting for sync after ${timeoutMs}ms`));
    }, timeoutMs);

    const onSync = (synced: boolean) => {
      if (!synced) {
        return;
      }
      clearTimeout(timer);
      provider.off("sync", onSync);
      resolve();
    };

    provider.on("sync", onSync);
    if (provider.synced) {
      clearTimeout(timer);
      provider.off("sync", onSync);
      resolve();
    }
  });
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  message = "Timed out waiting for condition"
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

export async function waitForConnected(
  provider: WebsocketProvider,
  timeoutMs = 8_000
): Promise<void> {
  await waitFor(
    () => Boolean((provider as unknown as { wsconnected?: boolean }).wsconnected),
    timeoutMs,
    "Timed out waiting for WebSocket to connect"
  );
}

export async function waitForText(
  ytext: Y.Text,
  expected: string,
  timeoutMs = 8_000
): Promise<void> {
  await waitFor(
    () => ytext.toString() === expected,
    timeoutMs,
    `Timed out waiting for text ${JSON.stringify(expected)}. Last value: ${JSON.stringify(ytext.toString())}`
  );
}

export async function ensureTestPostgres(
  databaseUrl: string,
  repoRoot: string
): Promise<void> {
  try {
    await execFileAsync("docker", ["compose", "up", "-d", "postgres"], {
      cwd: repoRoot
    });
  } catch {
    // Container may already exist from a previous run or a parallel suite.
  }

  const started = Date.now();
  while (Date.now() - started < 45_000) {
    try {
      const probe = await PostgresDocumentStore.connect(databaseUrl);
      await probe.close();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error("PostgreSQL did not become ready in time");
}
