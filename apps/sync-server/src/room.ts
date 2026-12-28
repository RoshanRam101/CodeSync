import {
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_LOCK_RENEW_MS,
  decodeAccessMessage,
  decodeLockMessage,
  deleteEntry,
  encodeAccessMessage,
  encodeLockMessage,
  entriesAffectedByFsPath,
  FS_ORIGIN,
  generateOwnerId,
  renameEntry,
  MAX_AWARENESS_UPDATE_BYTES,
  MESSAGE_ACCESS,
  MESSAGE_AWARENESS,
  MESSAGE_LOCK,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  projectPreview,
  sessionKind,
  YTEXT_FIELD,
  type AccessMessage,
  type LockMessage,
  type LockView
} from "@codesync/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { WebSocket, type RawData } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { AccessManager, type AccessEffect } from "./accessManager.js";
import { LockManager, type LockClock } from "./lockManager.js";
import { RESTORE_ORIGIN, type DocumentStore } from "./store.js";

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const LOCK_EXPIRE_INTERVAL_MS = 1_000;

export interface RoomStats {
  name: string;
  connections: number;
  documentLength: number;
  kind: "file" | "project";
  protectionEnabled: boolean;
  lockCount: number;
}

export interface RoomLockOptions {
  leaseMs?: number;
  renewMs?: number;
  clock?: LockClock;
  accessControl?: boolean;
}

interface PendingBroadcast {
  update: Uint8Array;
  origin: unknown;
}

/**
 * Collaboration room with durable Yjs snapshots and ephemeral locks.
 *
 * Updates are applied to the in-memory Y.Doc, persisted to the document
 * store, then broadcast. Other clients therefore only receive an update
 * after PostgreSQL (or the test store) has accepted it.
 *
 * When protected editing is enabled, client Yjs writes are trial-applied
 * and rejected before they become shared state.
 */
export class CollaborationRoom {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly connections = new Map<WebSocket, Set<number>>();
  readonly locks: LockManager;
  readonly access: AccessManager | undefined;
  private restored = false;
  private destroyed = false;
  private persistChain: Promise<void> = Promise.resolve();
  private pendingBroadcasts: PendingBroadcast[] = [];
  private expireTimer: ReturnType<typeof setInterval> | undefined;
  private readonly admitted = new Set<WebSocket>();
  private readonly preAdmitMessages = new Map<WebSocket, Uint8Array[]>();

  private constructor(
    readonly name: string,
    private readonly store: DocumentStore,
    lockOptions: RoomLockOptions
  ) {
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null);
    this.locks = new LockManager(
      lockOptions.leaseMs ?? DEFAULT_LOCK_LEASE_MS,
      lockOptions.renewMs ?? DEFAULT_LOCK_RENEW_MS,
      lockOptions.clock
    );
    this.doc.on("update", this.handleDocUpdate);
    this.awareness.on("update", this.handleAwarenessUpdate);
    this.access =
      lockOptions.accessControl === false
        ? undefined
        : new AccessManager(name, store);
  }

  static async restore(
    name: string,
    store: DocumentStore,
    lockOptions: RoomLockOptions = {}
  ): Promise<CollaborationRoom> {
    const room = new CollaborationRoom(name, store, lockOptions);
    const snapshot = await store.load(name);
    if (snapshot && snapshot.byteLength > 0) {
      Y.applyUpdate(room.doc, snapshot, RESTORE_ORIGIN);
    }
    if (room.access) {
      await room.access.restore();
    }
    room.restored = true;
    room.expireTimer = setInterval(() => {
      room.tickLocks();
    }, LOCK_EXPIRE_INTERVAL_MS);
    if (typeof room.expireTimer === "object" && "unref" in room.expireTimer) {
      room.expireTimer.unref();
    }
    return room;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  stats(): RoomStats {
    return {
      name: this.name,
      connections: this.connectionCount,
      documentLength: this.doc.getText(YTEXT_FIELD).length,
      kind: sessionKind(this.doc),
      protectionEnabled: this.locks.protectionEnabled,
      lockCount: this.locks.list().length
    };
  }

  addConnection(socket: WebSocket): void {
    if (!this.restored) {
      throw new Error(`Room ${this.name} is not restored`);
    }
    this.connections.set(socket, new Set());
    socket.binaryType = "arraybuffer";
    const ownerId = generateOwnerId();
    this.locks.attach(socket, ownerId);
    socket.on("message", (data) => {
      this.handleMessage(socket, toUint8Array(data));
    });
    if (this.access) {
      this.sendAccess(socket, this.access.issueChallenge(socket));
      return;
    }
    this.admitConnection(socket);
  }

  removeConnection(socket: WebSocket): void {
    const controlledIds = this.connections.get(socket);
    if (!controlledIds) {
      return;
    }
    this.connections.delete(socket);
    this.admitted.delete(socket);
    this.preAdmitMessages.delete(socket);
    this.access?.detach(socket);
    const released = this.locks.detach(socket);
    if (controlledIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(
        this.awareness,
        Array.from(controlledIds),
        null
      );
    }
    if (released.length > 0) {
      this.broadcastLockState();
    }
  }

  async waitForIdle(): Promise<void> {
    await this.persistChain.catch(() => undefined);
    if (this.pendingBroadcasts.length > 0) {
      await this.flushPersist().catch(() => undefined);
    }
    await this.access?.waitForIdle();
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    if (this.expireTimer) {
      clearInterval(this.expireTimer);
      this.expireTimer = undefined;
    }
    await this.waitForIdle();
    this.doc.off("update", this.handleDocUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    for (const socket of this.connections.keys()) {
      socket.close();
    }
    this.connections.clear();
    this.doc.destroy();
  }

  private tickLocks(): void {
    if (this.destroyed) {
      return;
    }
    const expired = this.locks.expire();
    if (expired.length > 0) {
      this.broadcastLockState();
    }
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === RESTORE_ORIGIN || this.destroyed || !this.restored) {
      return;
    }
    this.pendingBroadcasts.push({ update, origin });
    this.persistChain = this.persistChain
      .then(() => this.flushPersist())
      .catch((error) => {
        console.error(`[codesync] persist failed room=${this.name}`, error);
      });
  };

  private async flushPersist(): Promise<void> {
    if (this.pendingBroadcasts.length === 0 || this.destroyed) {
      return;
    }
    const batch = this.pendingBroadcasts;
    this.pendingBroadcasts = [];
    try {
      const snapshot = Y.encodeStateAsUpdate(this.doc);
      await this.store.save(
        this.name,
        snapshot,
        projectPreview(this.doc),
        sessionKind(this.doc)
      );
      for (const item of batch) {
        this.broadcast(encodeSyncUpdate(item.update), item.origin);
      }
    } catch (error) {
      this.pendingBroadcasts = [...batch, ...this.pendingBroadcasts];
      throw error;
    }
  }

  private handleAwarenessUpdate = (
    {
      added,
      updated,
      removed
    }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ): void => {
    const changed = added.concat(updated, removed);
    if (origin instanceof WebSocket) {
      const controlledIds = this.connections.get(origin);
      if (controlledIds) {
        added.forEach((id) => controlledIds.add(id));
        removed.forEach((id) => controlledIds.delete(id));
      }
      this.refreshOwnerLabel(origin);
    }
    if (added.length > 0 || removed.length > 0) {
      console.log(
        `[codesync] awareness room=${this.name} +${added.length} -${removed.length} states=${this.awareness.getStates().size}`
      );
    }
    if (changed.length === 0) {
      return;
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
    );
    this.broadcast(encoding.toUint8Array(encoder), null);
  };

  private handleMessage(socket: WebSocket, message: Uint8Array): void {
    try {
      const decoder = decoding.createDecoder(message);
      const messageType = decoding.readVarUint(decoder);
      if (messageType === MESSAGE_ACCESS) {
        this.handleAccess(socket, message);
        return;
      }
      if (!this.isAdmitted(socket)) {
        this.queuePreAdmit(socket, messageType, message);
        return;
      }
      switch (messageType) {
        case MESSAGE_SYNC: {
          if (this.locks.protectionEnabled && isClientWrite(message)) {
            this.handleProtectedSync(socket, message);
            break;
          }
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MESSAGE_SYNC);
          syncProtocol.readSyncMessage(decoder, encoder, this.doc, socket);
          if (encoding.length(encoder) > 1) {
            send(socket, encoding.toUint8Array(encoder));
          }
          break;
        }
        case MESSAGE_AWARENESS: {
          const update = decoding.readVarUint8Array(decoder);
          if (update.byteLength > MAX_AWARENESS_UPDATE_BYTES) {
            console.warn(
              `[codesync] dropped oversized awareness update room=${this.name} bytes=${update.byteLength}`
            );
            break;
          }
          awarenessProtocol.applyAwarenessUpdate(
            this.awareness,
            update,
            socket
          );
          break;
        }
        case MESSAGE_QUERY_AWARENESS: {
          this.sendAwarenessSnapshot(socket);
          break;
        }
        case MESSAGE_LOCK: {
          const parsed = decodeLockMessage(message);
          if (parsed) {
            this.handleLock(socket, parsed);
          }
          break;
        }
        default:
          break;
      }
    } catch (error) {
      console.error(`[codesync] failed to handle message in ${this.name}`, error);
    }
  }

  private handleProtectedSync(socket: WebSocket, message: Uint8Array): void {
    const decoder = decoding.createDecoder(message);
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    const update = decoding.readVarUint8Array(decoder);
    if (update.byteLength === 0) {
      return;
    }
    const ownerId = this.locks.ownerIdFor(socket) ?? "";
    const verdict = this.locks.evaluateUpdate(this.doc, update, ownerId);
    if (!verdict.ok) {
      this.sendLockMessage(socket, {
        type: "rejected-update",
        reason: verdict.reason ?? "Unauthorized edit.",
        fileId: verdict.fileId
      });
      return;
    }
    Y.applyUpdate(this.doc, update, socket);
    if (verdict.dropFileIds.length > 0) {
      for (const fileId of verdict.dropFileIds) {
        this.locks.dropFile(fileId);
      }
      this.broadcastLockState();
    }
  }

  private handleLock(socket: WebSocket, message: LockMessage): void {
    const ownerId = this.locks.ownerIdFor(socket);
    if (!ownerId) {
      return;
    }
    this.refreshOwnerLabel(socket);
    switch (message.type) {
      case "enable":
        this.locks.enable();
        this.broadcastLockState();
        break;
      case "disable":
        this.locks.disable();
        this.broadcastLockState();
        break;
      case "acquire": {
        const result = this.locks.acquire(
          ownerId,
          message.fileId,
          message.kind,
          this.doc,
          message.range
        );
        this.sendLockMessage(socket, {
          type: "result",
          requestId: message.requestId,
          ok: result.ok,
          reason: result.reason,
          lock: result.lock ? this.toView(result.lock) : undefined
        });
        if (result.ok) {
          this.broadcastLockState();
        }
        break;
      }
      case "release": {
        const result = this.locks.release(ownerId, message.lockId);
        if (result.ok) {
          this.broadcastLockState();
        }
        break;
      }
      case "renew":
        this.locks.renew(ownerId, message.lockIds);
        this.broadcastLockState();
        break;
      case "fs-op":
        this.handleFsOp(socket, ownerId, message);
        break;
      default:
        break;
    }
  }

  private handleFsOp(
    socket: WebSocket,
    ownerId: string,
    message: Extract<LockMessage, { type: "fs-op" }>
  ): void {
    const verdict = this.locks.checkFsOp(
      this.doc,
      ownerId,
      message.op,
      message.from
    );
    if (!verdict.ok) {
      this.sendLockMessage(socket, {
        type: "fs-result",
        requestId: message.requestId,
        ok: false,
        reason: verdict.reason,
        from: message.from,
        to: message.to
      });
      return;
    }

    if (message.op === "rename") {
      if (!message.to) {
        this.sendLockMessage(socket, {
          type: "fs-result",
          requestId: message.requestId,
          ok: false,
          reason: "Rename requires a destination path.",
          from: message.from
        });
        return;
      }
      let renamed: { ok: boolean; reason?: string } = { ok: false };
      this.doc.transact(() => {
        renamed = renameEntry(this.doc, message.from, message.to ?? "");
      }, FS_ORIGIN);
      this.sendLockMessage(socket, {
        type: "fs-result",
        requestId: message.requestId,
        ok: renamed.ok,
        reason: renamed.reason,
        from: message.from,
        to: message.to
      });
      return;
    }

    const affected = entriesAffectedByFsPath(this.doc, message.from);
    this.doc.transact(() => {
      deleteEntry(this.doc, message.from);
    }, FS_ORIGIN);
    if (affected.length > 0) {
      for (const entry of affected) {
        this.locks.dropFile(entry.id);
      }
      this.broadcastLockState();
    }
    this.sendLockMessage(socket, {
      type: "fs-result",
      requestId: message.requestId,
      ok: true,
      from: message.from
    });
  }

  private refreshOwnerLabel(socket: WebSocket): void {
    const ownerId = this.locks.ownerIdFor(socket);
    if (!ownerId) {
      return;
    }
    const ids = this.connections.get(socket);
    if (!ids) {
      return;
    }
    for (const clientId of ids) {
      const state = this.awareness.getStates().get(clientId) as
        | { user?: { name?: unknown; color?: unknown } }
        | undefined;
      const name = state?.user?.name;
      if (typeof name !== "string" || name.length === 0) {
        continue;
      }
      const color =
        typeof state?.user?.color === "string" ? state.user.color : "#64748b";
      this.locks.setOwnerLabel(ownerId, name, color);
      return;
    }
  }

  private toView(lock: {
    lockId: string;
    ownerId: string;
    fileId: string;
    kind: "file" | "range";
    range: LockView["range"];
    createdAt: number;
    expiresAt: number;
  }): LockView {
    return (
      this.locks.views().find((item) => item.lockId === lock.lockId) ?? {
        ...lock,
        ownerName: `Collaborator ${lock.ownerId.slice(-4)}`,
        ownerColor: "#64748b"
      }
    );
  }

  private sendLockState(socket?: WebSocket): void {
    const payload: LockMessage = {
      type: "state",
      protectionEnabled: this.locks.protectionEnabled,
      locks: this.locks.views(),
      now: Date.now()
    };
    const encoded = encodeLockMessage(payload);
    if (socket) {
      send(socket, encoded);
      return;
    }
    this.broadcast(encoded, null);
  }

  private broadcastLockState(): void {
    this.sendLockState();
  }

  private sendLockMessage(socket: WebSocket, message: LockMessage): void {
    send(socket, encodeLockMessage(message));
  }

  private isAdmitted(socket: WebSocket): boolean {
    return !this.access || this.admitted.has(socket);
  }

  private admitConnection(socket: WebSocket): void {
    if (!this.connections.has(socket) || this.admitted.has(socket)) {
      return;
    }
    this.admitted.add(socket);
    const ownerId = this.locks.ownerIdFor(socket);
    // y-websocket sets `synced` only after sync step 2. Pre-admit client
    // step 1 was dropped, so dump state first, then request their vector.
    if (this.access) {
      this.sendSyncStep2(socket);
    }
    this.sendSyncStep1(socket);
    this.replayPreAdmit(socket);
    this.sendAwarenessSnapshot(socket);
    if (ownerId) {
      this.sendLockMessage(socket, {
        type: "hello",
        ownerId,
        leaseMs: this.locks.leaseMs,
        renewMs: this.locks.renewMs
      });
    }
    this.sendLockState(socket);
    if (this.access?.roleFor(socket) === "host") {
      this.sendAccess(socket, this.access.roster());
      for (const request of this.access.pendingRequests()) {
        this.sendAccess(socket, request);
      }
    }
  }

  private handleAccess(socket: WebSocket, raw: Uint8Array): void {
    if (!this.access) {
      return;
    }
    const parsed = decodeAccessMessage(raw);
    if (!parsed) {
      return;
    }
    if (parsed.type === "hello") {
      this.applyAccessEffect(this.access.handleHello(socket, parsed), socket);
      return;
    }
    const effect = this.access.handleHostCommand(socket, parsed);
    if (effect) {
      this.applyAccessEffect(effect, socket);
    }
  }

  private applyAccessEffect(effect: AccessEffect, origin: WebSocket): void {
    if (effect.reply) {
      this.sendAccess(origin, effect.reply);
    }
    if (effect.notifyHosts && this.access) {
      for (const host of this.access.hostSockets()) {
        this.sendAccess(host, effect.notifyHosts);
      }
    }
    if (effect.notifyParticipant && this.access) {
      for (const socket of this.access.socketsFor(
        effect.notifyParticipant.participantId
      )) {
        this.sendAccess(socket, effect.notifyParticipant.message);
      }
    }
    for (const socket of effect.admit ?? []) {
      this.admitConnection(socket);
    }
    for (const socket of effect.disconnect ?? []) {
      try {
        socket.close(4001, "access-denied");
      } catch {
        socket.terminate();
      }
    }
  }

  private sendAccess(socket: WebSocket, message: AccessMessage): void {
    send(socket, encodeAccessMessage(message));
  }

  private sendSyncStep1(socket: WebSocket): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, this.doc);
    send(socket, encoding.toUint8Array(encoder));
  }

  private sendSyncStep2(socket: WebSocket): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep2(encoder, this.doc);
    send(socket, encoding.toUint8Array(encoder));
  }

  private queuePreAdmit(
    socket: WebSocket,
    messageType: number,
    message: Uint8Array
  ): void {
    if (
      messageType !== MESSAGE_SYNC &&
      messageType !== MESSAGE_AWARENESS &&
      messageType !== MESSAGE_QUERY_AWARENESS
    ) {
      return;
    }
    const queued = this.preAdmitMessages.get(socket) ?? [];
    if (queued.length >= 16) {
      return;
    }
    queued.push(Uint8Array.from(message));
    this.preAdmitMessages.set(socket, queued);
  }

  private replayPreAdmit(socket: WebSocket): void {
    const queued = this.preAdmitMessages.get(socket);
    this.preAdmitMessages.delete(socket);
    if (!queued) {
      return;
    }
    for (const message of queued) {
      this.handleMessage(socket, message);
    }
  }

  private sendAwarenessSnapshot(socket: WebSocket): void {
    const states = this.awareness.getStates();
    if (states.size === 0) {
      return;
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(
        this.awareness,
        Array.from(states.keys())
      )
    );
    send(socket, encoding.toUint8Array(encoder));
  }

  private broadcast(message: Uint8Array, origin: unknown): void {
    for (const socket of this.connections.keys()) {
      if (socket !== origin && this.isAdmitted(socket)) {
        send(socket, message);
      }
    }
  }
}

function isClientWrite(message: Uint8Array): boolean {
  try {
    const decoder = decoding.createDecoder(message);
    decoding.readVarUint(decoder);
    const syncType = decoding.readVarUint(decoder);
    return (
      syncType === syncProtocol.messageYjsUpdate ||
      syncType === syncProtocol.messageYjsSyncStep2
    );
  } catch {
    return false;
  }
}

function encodeSyncUpdate(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

export function send(socket: WebSocket, message: Uint8Array): void {
  if (socket.readyState !== WS_CONNECTING && socket.readyState !== WS_OPEN) {
    return;
  }
  try {
    socket.send(message, (error) => {
      if (error) {
        socket.close();
      }
    });
  } catch {
    socket.close();
  }
}

function toUint8Array(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    return new Uint8Array(Buffer.concat(data));
  }
  return new Uint8Array(data);
}
