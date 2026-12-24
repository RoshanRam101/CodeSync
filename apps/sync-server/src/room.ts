import {
  MESSAGE_AWARENESS,
  MESSAGE_SYNC,
  YTEXT_FIELD
} from "@codesync/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { WebSocket, type RawData } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

const WS_CONNECTING = 0;
const WS_OPEN = 1;

export interface RoomStats {
  name: string;
  connections: number;
  documentLength: number;
}

/**
 * In-memory collaboration room.
 *
 * Documents stay alive after the last client disconnects so remaining
 * work is not tied to any developer's laptop. Milestone 2 will persist
 * this state to PostgreSQL; until then a server restart still loses it.
 */
export class CollaborationRoom {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly connections = new Map<WebSocket, Set<number>>();

  constructor(readonly name: string) {
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null);
    this.doc.on("update", this.handleDocUpdate);
    this.awareness.on("update", this.handleAwarenessUpdate);
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  stats(): RoomStats {
    return {
      name: this.name,
      connections: this.connectionCount,
      documentLength: this.doc.getText(YTEXT_FIELD).length
    };
  }

  addConnection(socket: WebSocket): void {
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

  destroy(): void {
    this.doc.off("update", this.handleDocUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    for (const socket of this.connections.keys()) {
      socket.close();
    }
    this.connections.clear();
    this.doc.destroy();
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    this.broadcast(encoding.toUint8Array(encoder), origin);
  };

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
          awarenessProtocol.applyAwarenessUpdate(
            this.awareness,
            decoding.readVarUint8Array(decoder),
            socket
          );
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
