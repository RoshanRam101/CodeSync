import {
  MAX_AWARENESS_UPDATE_BYTES,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  projectPreview,
  sessionKind,
  YTEXT_FIELD
} from "@codesync/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { WebSocket, type RawData } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { RESTORE_ORIGIN, type DocumentStore } from "./store.js";

const WS_CONNECTING = 0;
const WS_OPEN = 1;

export interface RoomStats {
  name: string;
  connections: number;
  documentLength: number;
  kind: "file" | "project";
}

interface PendingBroadcast {
  update: Uint8Array;
  origin: unknown;
}

/**
 * Collaboration room with durable Yjs snapshots.
 *
 * Updates are applied to the in-memory Y.Doc, persisted to the document
 * store, then broadcast. Other clients therefore only receive an update
 * after PostgreSQL (or the test store) has accepted it.
 */
export class CollaborationRoom {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly connections = new Map<WebSocket, Set<number>>();
  private restored = false;
  private destroyed = false;
  private persistChain: Promise<void> = Promise.resolve();
  private pendingBroadcasts: PendingBroadcast[] = [];

  private constructor(
    readonly name: string,
    private readonly store: DocumentStore
  ) {
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null);
    this.doc.on("update", this.handleDocUpdate);
    this.awareness.on("update", this.handleAwarenessUpdate);
  }

  static async restore(
    name: string,
    store: DocumentStore
  ): Promise<CollaborationRoom> {
    const room = new CollaborationRoom(name, store);
    const snapshot = await store.load(name);
    if (snapshot && snapshot.byteLength > 0) {
      Y.applyUpdate(room.doc, snapshot, RESTORE_ORIGIN);
    }
    room.restored = true;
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
      kind: sessionKind(this.doc)
    };
  }

  addConnection(socket: WebSocket): void {
    if (!this.restored) {
      throw new Error(`Room ${this.name} is not restored`);
    }
    this.connections.set(socket, new Set());
    socket.binaryType = "arraybuffer";
    socket.on("message", (data) => {
      this.handleMessage(socket, toUint8Array(data));
    });
    this.sendSyncStep1(socket);
    this.sendAwarenessSnapshot(socket);
  }

  removeConnection(socket: WebSocket): void {
    const controlledIds = this.connections.get(socket);
    if (!controlledIds) {
      return;
    }
    this.connections.delete(socket);
    if (controlledIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(
        this.awareness,
        Array.from(controlledIds),
        null
      );
    }
  }

  async waitForIdle(): Promise<void> {
    await this.persistChain.catch(() => undefined);
    if (this.pendingBroadcasts.length > 0) {
      await this.flushPersist().catch(() => undefined);
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    await this.waitForIdle();
    this.doc.off("update", this.handleDocUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    for (const socket of this.connections.keys()) {
      socket.close();
    }
    this.connections.clear();
    this.doc.destroy();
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
      switch (messageType) {
        case MESSAGE_SYNC: {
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
        default:
          break;
      }
    } catch (error) {
      console.error(`[codesync] failed to handle message in ${this.name}`, error);
    }
  }

  private sendSyncStep1(socket: WebSocket): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, this.doc);
    send(socket, encoding.toUint8Array(encoder));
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
      if (socket !== origin) {
        send(socket, message);
      }
    }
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
