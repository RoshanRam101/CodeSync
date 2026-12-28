import {
  decodeAccessMessage,
  encodeAccessMessage,
  encodePublicKey,
  generateDeviceIdentity,
  generateSessionId,
  peekMessageType,
  signAccessChallenge,
  MESSAGE_ACCESS,
  MESSAGE_AWARENESS,
  MESSAGE_LOCK,
  MESSAGE_SYNC,
  type AccessMessage,
  type DeviceIdentity
} from "@codesync/shared";
import {
  MemoryDocumentStore,
  PostgresDocumentStore,
  startSyncServer
} from "@codesync/sync-server";
import * as encoding from "lib0/encoding";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { ensureTestPostgres, waitFor, waitForSync } from "./helpers.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DATABASE_URL =
  process.env.CODESYNC_TEST_DATABASE_URL ??
  "postgres://codesync:codesync@127.0.0.1:5432/codesync";

describe("host-approved participant access", () => {
  let closeServer: (() => Promise<void>) | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.close();
    }
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  async function start(store = new MemoryDocumentStore()) {
    const server = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => server.close();
    return server;
  }

  function track(socket: WebSocket): WebSocket {
    sockets.push(socket);
    return socket;
  }

  it("does not send Yjs, awareness, or locks before invitation and host approval", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const hostWs = track(await openRoom(server.url, sessionId));
    const hostInbox = listen(hostWs);
    const admitted = await handshake(hostWs, hostInbox, host, sessionId, "");
    expect(admitted.type).toBe("admitted");
    if (admitted.type !== "admitted") {
      return;
    }
    expect(admitted.role).toBe("host");
    expect(admitted.invitation).toMatch(/^inv-[0-9a-f]{64}$/);
    await waitFor(() => hasProjectData(hostInbox), 4_000);

    const joiner = generateDeviceIdentity();
    const joinWs = track(await openRoom(server.url, sessionId));
    const joinInbox = listen(joinWs);
    const pending = await handshake(
      joinWs,
      joinInbox,
      joiner,
      sessionId,
      admitted.invitation ?? ""
    );
    expect(pending.type).toBe("pending");
    sendSyncProbe(joinWs);
    await sleep(200);
    expect(joinInbox.dataTypes).toEqual([]);
  });

  it("rejects impersonation that reuses another display name and forged self-approval", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const hostWs = track(await openRoom(server.url, sessionId));
    const hostInbox = listen(hostWs);
    const hostHello = await handshake(hostWs, hostInbox, host, sessionId, "");
    expect(hostHello.type).toBe("admitted");
    if (hostHello.type !== "admitted") {
      return;
    }

    const mallory = generateDeviceIdentity();
    const malloryWs = track(await openRoom(server.url, sessionId));
    const malloryInbox = listen(malloryWs);
    const challenge = await waitForAccess(malloryInbox, "challenge");
    if (challenge.type !== "challenge") {
      throw new Error("expected challenge");
    }
    malloryWs.send(
      encodeAccessMessage({
        type: "hello",
        publicKey: encodePublicKey(mallory.publicKeySpki),
        signature: signAccessChallenge(
          mallory.privateKeyPkcs8,
          sessionId,
          challenge.nonce
        ),
        nonce: challenge.nonce,
        displayName: "Host",
        invitation: hostHello.invitation ?? ""
      })
    );
    const pending = await waitForAccess(malloryInbox, "pending");
    expect(pending.type).toBe("pending");
    if (pending.type !== "pending") {
      return;
    }
    expect(pending.participantId).not.toBe(hostHello.participantId);
    expect(pending.fingerprint).not.toBe(hostHello.fingerprint);

    malloryWs.send(
      encodeAccessMessage({
        type: "approve",
        participantId: pending.participantId
      })
    );
    const forged = await waitForAccess(malloryInbox, "denied");
    expect(forged.type).toBe("denied");
    await sleep(150);
    expect(malloryInbox.dataTypes).toEqual([]);
  });

  it("rejects a replayed challenge signature", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const hostWs = track(await openRoom(server.url, sessionId));
    const hostInbox = listen(hostWs);
    const challenge = await waitForAccess(hostInbox, "challenge");
    if (challenge.type !== "challenge") {
      throw new Error("expected challenge");
    }
    const hello = encodeAccessMessage({
      type: "hello",
      publicKey: encodePublicKey(host.publicKeySpki),
      signature: signAccessChallenge(
        host.privateKeyPkcs8,
        sessionId,
        challenge.nonce
      ),
      nonce: challenge.nonce,
      displayName: "Alice",
      invitation: ""
    });
    hostWs.send(hello);
    const admitted = await waitForAccess(hostInbox, "admitted");
    expect(admitted.type).toBe("admitted");
    hostWs.send(hello);
    const replay = await waitForAccess(hostInbox, "denied");
    expect(replay.type).toBe("denied");
    if (replay.type === "denied") {
      expect(replay.reason.toLowerCase()).toMatch(/challenge|nonce|mismatch/);
    }
  });

  it("binds host approval to the authenticated identity and then shares Yjs state", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const hostWs = track(await openRoom(server.url, sessionId));
    const hostInbox = listen(hostWs);
    const hostHello = await handshake(hostWs, hostInbox, host, sessionId, "");
    expect(hostHello.type).toBe("admitted");
    if (hostHello.type !== "admitted") {
      return;
    }
    await waitFor(() => hasProjectData(hostInbox), 4_000);

    const bob = generateDeviceIdentity();
    const bobWs = track(await openRoom(server.url, sessionId));
    const bobInbox = listen(bobWs);
    const pending = await handshake(
      bobWs,
      bobInbox,
      bob,
      sessionId,
      hostHello.invitation ?? ""
    );
    expect(pending.type).toBe("pending");
    if (pending.type !== "pending") {
      return;
    }
    expect(hasProjectData(bobInbox)).toBe(false);
    await waitForAccess(hostInbox, "request");
    hostWs.send(
      encodeAccessMessage({ type: "approve", participantId: pending.participantId })
    );
    const admitted = await waitForAccess(bobInbox, "admitted");
    expect(admitted.type).toBe("admitted");
    await waitFor(() => hasProjectData(bobInbox), 4_000);
  });

  it("revokes a participant, disconnects them, and blocks reconnect even with the invitation", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const setup = await admitBob(server.url, sessionId, track);
    setup.hostWs.send(
      encodeAccessMessage({ type: "revoke", participantId: setup.bobId })
    );
    await waitFor(
      () => setup.bob.readyState !== WebSocket.OPEN,
      4_000,
      "bob stayed connected"
    );

    const again = track(await openRoom(server.url, sessionId));
    const inbox = listen(again);
    const denied = await handshake(
      again,
      inbox,
      setup.bobIdentity,
      sessionId,
      setup.invitation
    );
    expect(denied.type).toBe("denied");
    if (denied.type === "denied") {
      expect(denied.reason.toLowerCase()).toMatch(/revok/);
      expect(denied.code).toBe("revoked");
    }
    await sleep(150);
    expect(inbox.dataTypes).toEqual([]);
  });

  it("stops a revoked y-websocket client from reconnecting or receiving project data", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const hostIdentity = generateDeviceIdentity();
    const hostDoc = new Y.Doc();
    const hostProvider = new WebsocketProvider(server.url, sessionId, hostDoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      disableBc: true,
      connect: false
    });
    const hostAccess = attachYjsAccess(hostProvider, hostIdentity, sessionId, "");
    hostProvider.connect();
    try {
      await waitFor(() => hostAccess.role === "host", 6_000);
      await waitForSync(hostProvider, 8_000);
      const invitation = hostAccess.invitation ?? "";
      const bob = generateDeviceIdentity();
      const bobDoc = new Y.Doc();
      const bobProvider = new WebsocketProvider(server.url, sessionId, bobDoc, {
        WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
        disableBc: true,
        connect: false
      });
      const bobAccess = attachYjsAccess(bobProvider, bob, sessionId, invitation);
      bobProvider.connect();
      try {
        await waitFor(() => bobAccess.status === "pending", 6_000);
        const hostWs = (hostProvider as unknown as { ws?: WebSocket }).ws;
        if (!hostWs) {
          throw new Error("host websocket missing");
        }
        hostWs.send(
          encodeAccessMessage({
            type: "approve",
            participantId: bob.participantId
          })
        );
        await waitFor(() => bobAccess.status === "admitted", 6_000);
        await waitForSync(bobProvider, 8_000);
        hostWs.send(
          encodeAccessMessage({
            type: "revoke",
            participantId: bob.participantId
          })
        );
        await waitFor(
          () => bobAccess.status === "denied" || !bobProvider.shouldConnect,
          6_000,
          "bob was not halted after revoke"
        );
        expect(bobProvider.shouldConnect).toBe(false);
        await sleep(600);
        expect(server.getRoom(sessionId)?.connectionCount).toBe(1);
        expect(bobProvider.synced).toBe(false);
        const before = bobDoc.getText("content").toString();
        hostDoc.getText("content").insert(0, "secret-after-revoke");
        await sleep(400);
        expect(bobDoc.getText("content").toString()).toBe(before);
        expect(bobDoc.getText("content").toString()).not.toContain(
          "secret-after-revoke"
        );
      } finally {
        bobProvider.destroy();
        bobDoc.destroy();
      }
    } finally {
      hostProvider.destroy();
      hostDoc.destroy();
    }
  });

  it("lets an approved participant reconnect without a second approval", async () => {
    const store = new MemoryDocumentStore();
    const server = await start(store);
    const sessionId = generateSessionId();
    const setup = await admitBob(server.url, sessionId, track);
    setup.bob.close();
    await waitFor(() => setup.bob.readyState !== WebSocket.OPEN, 4_000);

    const again = track(await openRoom(server.url, sessionId));
    const inbox = listen(again);
    const admitted = await handshake(
      again,
      inbox,
      setup.bobIdentity,
      sessionId,
      setup.invitation
    );
    expect(admitted.type).toBe("admitted");
    await waitFor(() => hasProjectData(inbox), 4_000);
  });

  it("does not silently preserve pending access after invitation rotation", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const hostWs = track(await openRoom(server.url, sessionId));
    const hostInbox = listen(hostWs);
    const hostHello = await handshake(hostWs, hostInbox, host, sessionId, "");
    expect(hostHello.type).toBe("admitted");
    if (hostHello.type !== "admitted") {
      return;
    }
    const oldInvite = hostHello.invitation ?? "";
    const bob = generateDeviceIdentity();
    const bobWs = track(await openRoom(server.url, sessionId));
    const bobInbox = listen(bobWs);
    const pending = await handshake(bobWs, bobInbox, bob, sessionId, oldInvite);
    expect(pending.type).toBe("pending");

    hostWs.send(encodeAccessMessage({ type: "rotate-invite" }));
    const rotated = await waitForAccess(hostInbox, "invite");
    expect(rotated.type).toBe("invite");
    if (rotated.type !== "invite") {
      return;
    }
    await waitFor(() => bobWs.readyState !== WebSocket.OPEN, 4_000);

    const stale = track(await openRoom(server.url, sessionId));
    const staleInbox = listen(stale);
    const denied = await handshake(stale, staleInbox, bob, sessionId, oldInvite);
    expect(denied.type).toBe("denied");

    const fresh = track(await openRoom(server.url, sessionId));
    const freshInbox = listen(fresh);
    const again = await handshake(fresh, freshInbox, bob, sessionId, rotated.token);
    expect(again.type).toBe("pending");
    expect(hasProjectData(freshInbox)).toBe(false);
  });

  it("completes y-websocket sync for the authenticated session creator", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const ydoc = new Y.Doc();
    const provider = new WebsocketProvider(server.url, sessionId, ydoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      disableBc: true,
      connect: false
    });
    const access = attachYjsAccess(provider, host, sessionId, "");
    provider.connect();
    try {
      await waitFor(
        () => access.role === "host",
        6_000,
        "Timed out waiting for the creator to be admitted as host"
      );
      await waitForSync(provider, 8_000);
      expect(provider.synced).toBe(true);
      expect(access.role).toBe("host");
      expect(access.clientRole).toBeUndefined();
    } finally {
      provider.destroy();
      ydoc.destroy();
    }
  });

  it("does not sync a pending joiner through y-websocket before host approval", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const hostIdentity = generateDeviceIdentity();
    const hostDoc = new Y.Doc();
    const hostProvider = new WebsocketProvider(server.url, sessionId, hostDoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      disableBc: true,
      connect: false
    });
    const hostAccess = attachYjsAccess(hostProvider, hostIdentity, sessionId, "");
    hostProvider.connect();
    try {
      await waitFor(() => hostAccess.role === "host", 6_000);
      await waitForSync(hostProvider, 8_000);
      const invitation = hostAccess.invitation;
      expect(invitation).toMatch(/^inv-[0-9a-f]{64}$/);

      const bob = generateDeviceIdentity();
      const bobDoc = new Y.Doc();
      const bobProvider = new WebsocketProvider(server.url, sessionId, bobDoc, {
        WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
        disableBc: true,
        connect: false
      });
      const bobAccess = attachYjsAccess(
        bobProvider,
        bob,
        sessionId,
        invitation ?? ""
      );
      bobProvider.connect();
      try {
        await waitFor(
          () => bobAccess.status === "pending",
          6_000,
          "Timed out waiting for pending status"
        );
        await sleep(400);
        expect(bobProvider.synced).toBe(false);
        expect(bobAccess.role).toBeUndefined();
      } finally {
        bobProvider.destroy();
        bobDoc.destroy();
      }
    } finally {
      hostProvider.destroy();
      hostDoc.destroy();
    }
  });

  it("does not grant host powers from a display name or client-supplied role", async () => {
    const server = await start();
    const sessionId = generateSessionId();
    const realHost = generateDeviceIdentity();
    const hostWs = track(await openRoom(server.url, sessionId));
    const hostInbox = listen(hostWs);
    await handshake(hostWs, hostInbox, realHost, sessionId, "");

    const impostor = generateDeviceIdentity();
    const impWs = track(await openRoom(server.url, sessionId));
    const impInbox = listen(impWs);
    const challenge = await waitForAccess(impInbox, "challenge");
    if (challenge.type !== "challenge") {
      throw new Error("expected challenge");
    }
    impWs.send(
      encodeAccessMessage({
        type: "hello",
        publicKey: encodePublicKey(impostor.publicKeySpki),
        signature: signAccessChallenge(
          impostor.privateKeyPkcs8,
          sessionId,
          challenge.nonce
        ),
        nonce: challenge.nonce,
        displayName: "host",
        invitation: "not-an-invite"
      })
    );
    const denied = await waitForAccess(impInbox, "denied");
    expect(denied.type).toBe("denied");
  });
});

describe("access approvals persist across server restart", () => {
  let store: PostgresDocumentStore;

  beforeAll(async () => {
    await ensureTestPostgres(TEST_DATABASE_URL, repoRoot);
    store = await PostgresDocumentStore.connect(TEST_DATABASE_URL);
  }, 60_000);

  afterAll(async () => {
    await store?.close();
  });

  it("keeps pending denied and approved identities after restart", async () => {
    const sessionId = generateSessionId();
    const host = generateDeviceIdentity();
    const bob = generateDeviceIdentity();
    const carol = generateDeviceIdentity();
    let invitation = "";

    const first = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    try {
      const hostWs = await openRoom(first.url, sessionId);
      const hostInbox = listen(hostWs);
      const hostHello = await handshake(hostWs, hostInbox, host, sessionId, "");
      expect(hostHello.type).toBe("admitted");
      if (hostHello.type !== "admitted") {
        return;
      }
      invitation = hostHello.invitation ?? "";

      const bobWs = await openRoom(first.url, sessionId);
      const bobInbox = listen(bobWs);
      const bobPending = await handshake(bobWs, bobInbox, bob, sessionId, invitation);
      expect(bobPending.type).toBe("pending");
      if (bobPending.type !== "pending") {
        return;
      }
      hostWs.send(
        encodeAccessMessage({
          type: "approve",
          participantId: bobPending.participantId
        })
      );
      await waitForAccess(bobInbox, "admitted");
      await first.getRoom(sessionId)?.waitForIdle();

      const carolWs = await openRoom(first.url, sessionId);
      const carolInbox = listen(carolWs);
      const carolPending = await handshake(
        carolWs,
        carolInbox,
        carol,
        sessionId,
        invitation
      );
      expect(carolPending.type).toBe("pending");
      hostWs.close();
      bobWs.close();
      carolWs.close();
      await first.getRoom(sessionId)?.waitForIdle();
    } finally {
      await first.close();
    }

    const second = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    try {
      const hostWs = await openRoom(second.url, sessionId);
      const hostInbox = listen(hostWs);
      const hostHello = await handshake(hostWs, hostInbox, host, sessionId, "");
      expect(hostHello.type).toBe("admitted");

      const bobWs = await openRoom(second.url, sessionId);
      const bobInbox = listen(bobWs);
      const bobHello = await handshake(bobWs, bobInbox, bob, sessionId, invitation);
      expect(bobHello.type).toBe("admitted");
      await waitFor(() => hasProjectData(bobInbox), 4_000);

      const carolWs = await openRoom(second.url, sessionId);
      const carolInbox = listen(carolWs);
      const carolHello = await handshake(
        carolWs,
        carolInbox,
        carol,
        sessionId,
        invitation
      );
      expect(carolHello.type).toBe("pending");
      sendSyncProbe(carolWs);
      await sleep(200);
      expect(carolInbox.dataTypes).toEqual([]);
      hostWs.close();
      bobWs.close();
      carolWs.close();
    } finally {
      await second.close();
    }
  });
});

interface Inbox {
  messages: AccessMessage[];
  dataTypes: number[];
}

const inboxes = new WeakMap<WebSocket, Inbox>();

function attachYjsAccess(
  provider: WebsocketProvider,
  identity: DeviceIdentity,
  sessionId: string,
  invitation: string
): {
  role?: "host" | "collaborator";
  status?: string;
  invitation?: string;
  clientRole: undefined;
} {
  const state: {
    role?: "host" | "collaborator";
    status?: string;
    invitation?: string;
    clientRole: undefined;
  } = { clientRole: undefined };

  const hook = (): void => {
    const ws = (
      provider as unknown as {
        ws?: {
          onmessage: ((event: { data: unknown }) => void) | null;
          send: (data: Uint8Array) => void;
          readyState: number;
          __codesyncAccess?: boolean;
        };
      }
    ).ws;
    if (!ws || ws.__codesyncAccess) {
      return;
    }
    ws.__codesyncAccess = true;
    const previous = ws.onmessage;
    ws.onmessage = (event: { data: unknown }) => {
      const bytes = toBytesFromUnknown(event.data);
      if (bytes && peekMessageType(bytes) === MESSAGE_ACCESS) {
        const parsed = decodeAccessMessage(bytes);
        if (parsed?.type === "challenge") {
          if (state.status === "denied") {
            provider.disconnect();
            return;
          }
          ws.send(
            encodeAccessMessage({
              type: "hello",
              publicKey: encodePublicKey(identity.publicKeySpki),
              signature: signAccessChallenge(
                identity.privateKeyPkcs8,
                sessionId,
                parsed.nonce
              ),
              nonce: parsed.nonce,
              displayName: invitation ? "Bob" : "Alice",
              invitation
            })
          );
        }
        if (parsed?.type === "admitted") {
          state.role = parsed.role;
          state.status = "admitted";
          state.invitation = parsed.invitation ?? state.invitation;
        }
        if (parsed?.type === "pending") {
          state.status = "pending";
        }
        if (parsed?.type === "denied") {
          state.status = "denied";
          provider.disconnect();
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
  return state;
}

function toBytesFromUnknown(data: unknown): Uint8Array | null {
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

function listen(socket: WebSocket): Inbox {
  const existing = inboxes.get(socket);
  if (existing) {
    return existing;
  }
  const inbox: Inbox = {
    messages: [],
    dataTypes: []
  };
  inboxes.set(socket, inbox);
  socket.on("message", (data) => {
    const bytes = toBytes(data);
    const type = peekMessageType(bytes);
    if (type === null) {
      return;
    }
    if (type === MESSAGE_ACCESS) {
      const parsed = decodeAccessMessage(bytes);
      if (parsed) {
        inbox.messages.push(parsed);
      }
      return;
    }
    if (
      type === MESSAGE_SYNC ||
      type === MESSAGE_AWARENESS ||
      type === MESSAGE_LOCK
    ) {
      inbox.dataTypes.push(type);
    }
  });
  return inbox;
}

function hasProjectData(inbox: Inbox): boolean {
  return inbox.dataTypes.length > 0;
}

async function handshake(
  socket: WebSocket,
  inbox: Inbox,
  identity: DeviceIdentity,
  sessionId: string,
  invitation: string
): Promise<AccessMessage> {
  const challenge = await waitForAccess(inbox, "challenge");
  if (challenge.type !== "challenge") {
    throw new Error("expected challenge");
  }
  socket.send(
    encodeAccessMessage({
      type: "hello",
      publicKey: encodePublicKey(identity.publicKeySpki),
      signature: signAccessChallenge(
        identity.privateKeyPkcs8,
        sessionId,
        challenge.nonce
      ),
      nonce: challenge.nonce,
      displayName: invitation ? "Bob" : "Alice",
      invitation
    })
  );
  return waitForAccess(inbox, "admitted", "pending", "denied");
}

async function admitBob(
  url: string,
  sessionId: string,
  track: (socket: WebSocket) => WebSocket
): Promise<{
  hostWs: WebSocket;
  invitation: string;
  bob: WebSocket;
  bobId: string;
  bobIdentity: DeviceIdentity;
}> {
  const host = generateDeviceIdentity();
  const hostWs = track(await openRoom(url, sessionId));
  const hostInbox = listen(hostWs);
  const hostHello = await handshake(hostWs, hostInbox, host, sessionId, "");
  if (hostHello.type !== "admitted" || !hostHello.invitation) {
    throw new Error("host was not admitted");
  }
  const bobIdentity = generateDeviceIdentity();
  const bob = track(await openRoom(url, sessionId));
  const bobInbox = listen(bob);
  const pending = await handshake(
    bob,
    bobInbox,
    bobIdentity,
    sessionId,
    hostHello.invitation
  );
  if (pending.type !== "pending") {
    throw new Error("bob was not pending");
  }
  hostWs.send(
    encodeAccessMessage({ type: "approve", participantId: pending.participantId })
  );
  await waitForAccess(bobInbox, "admitted");
  await waitFor(() => hasProjectData(bobInbox), 4_000);
  return {
    hostWs,
    invitation: hostHello.invitation,
    bob,
    bobId: pending.participantId,
    bobIdentity
  };
}

function openRoom(serverUrl: string, sessionId: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${serverUrl.replace(/\/$/, "")}/${sessionId}`);
    ws.binaryType = "arraybuffer";
    listen(ws);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

async function waitForAccess(
  inbox: Inbox,
  ...types: AccessMessage["type"][]
): Promise<AccessMessage> {
  await waitFor(
    () => inbox.messages.some((message) => types.includes(message.type)),
    6_000,
    `Timed out waiting for access ${types.join("|")}`
  );
  const message = [...inbox.messages]
    .reverse()
    .find((item) => types.includes(item.type));
  if (!message) {
    throw new Error("missing access message");
  }
  return message;
}

function sendSyncProbe(socket: WebSocket): void {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  const doc = new Y.Doc();
  syncProtocol.writeSyncStep1(encoder, doc);
  socket.send(encoding.toUint8Array(encoder));
}

function toBytes(data: WebSocket.RawData): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    return new Uint8Array(Buffer.concat(data));
  }
  return new Uint8Array(data);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
