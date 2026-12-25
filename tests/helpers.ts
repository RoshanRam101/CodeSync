import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  decodeLockMessage,
  encodeLockMessage,
  generateRequestId,
  peekMessageType,
  MESSAGE_LOCK,
  YTEXT_FIELD,
  type LockMessage,
  type LockView
} from "@codesync/shared";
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

export interface LockInbox {
  messages: LockMessage[];
  ownerId?: string;
  protectionEnabled: boolean;
  locks: LockView[];
}

export function hookLockInbox(provider: WebsocketProvider): LockInbox {
  const inbox: LockInbox = {
    messages: [],
    protectionEnabled: false,
    locks: []
  };

  const hook = (): void => {
    const ws = providerSocket(provider);
    if (!ws || (ws as { __codesyncLock?: boolean }).__codesyncLock) {
      return;
    }
    (ws as { __codesyncLock?: boolean }).__codesyncLock = true;
    const previous = ws.onmessage;
    ws.onmessage = (event: { data: unknown }) => {
      const bytes = toMessageBytes(event.data);
      if (bytes && peekMessageType(bytes) === MESSAGE_LOCK) {
        const parsed = decodeLockMessage(bytes);
        if (parsed) {
          inbox.messages.push(parsed);
          if (parsed.type === "hello") {
            inbox.ownerId = parsed.ownerId;
          }
          if (parsed.type === "state") {
            inbox.protectionEnabled = parsed.protectionEnabled;
            inbox.locks = parsed.locks;
          }
        }
        return;
      }
      if (typeof previous === "function") {
        previous.call(ws, event);
      }
    };
  };

  hook();
  provider.on("status", (event: { status: string }) => {
    if (event.status === "connected") {
      hook();
    }
  });
  return inbox;
}

export function sendLock(
  provider: WebsocketProvider,
  message: LockMessage
): void {
  const ws = providerSocket(provider);
  if (!ws || ws.readyState !== 1) {
    throw new Error("WebSocket is not open");
  }
  ws.send(encodeLockMessage(message));
}

export async function enableProtection(
  provider: WebsocketProvider,
  inbox: LockInbox
): Promise<void> {
  sendLock(provider, { type: "enable" });
  await waitFor(
    () => inbox.protectionEnabled,
    8_000,
    "Timed out waiting for protected editing to enable"
  );
}

export async function acquireLock(
  provider: WebsocketProvider,
  inbox: LockInbox,
  fileId: string,
  kind: "file" | "range",
  range?: { start: number[]; end: number[] }
): Promise<Extract<LockMessage, { type: "result" }>> {
  const requestId = generateRequestId();
  sendLock(provider, {
    type: "acquire",
    requestId,
    fileId,
    kind,
    range
  });
  await waitFor(
    () =>
      inbox.messages.some(
        (message) => message.type === "result" && message.requestId === requestId
      ),
    8_000,
    "Timed out waiting for lock acquire result"
  );
  const result = inbox.messages.find(
    (message) => message.type === "result" && message.requestId === requestId
  );
  if (!result || result.type !== "result") {
    throw new Error("Missing lock result");
  }
  return result;
}

export async function requestFsOp(
  provider: WebsocketProvider,
  inbox: LockInbox,
  op: "rename" | "delete",
  from: string,
  to?: string
): Promise<Extract<LockMessage, { type: "fs-result" }>> {
  const requestId = generateRequestId();
  sendLock(provider, {
    type: "fs-op",
    requestId,
    op,
    from,
    to
  });
  await waitFor(
    () =>
      inbox.messages.some(
        (message) => message.type === "fs-result" && message.requestId === requestId
      ),
    8_000,
    "Timed out waiting for filesystem operation result"
  );
  const result = inbox.messages.find(
    (message) => message.type === "fs-result" && message.requestId === requestId
  );
  if (!result || result.type !== "fs-result") {
    throw new Error("Missing fs-result");
  }
  return result;
}

function providerSocket(
  provider: WebsocketProvider
): { onmessage: ((event: { data: unknown }) => void) | null; send: (data: Uint8Array) => void; readyState: number } | null {
  return (provider as unknown as {
    ws?: {
      onmessage: ((event: { data: unknown }) => void) | null;
      send: (data: Uint8Array) => void;
      readyState: number;
    };
  }).ws ?? null;
}

function toMessageBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(data)) {
    return new Uint8Array(data);
  }
  return null;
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
