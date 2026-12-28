import {
  classifyAccessFailure,
  decodeAccessMessage,
  encodeAccessMessage,
  encodePublicKey,
  peekMessageType,
  signAccessChallenge,
  MESSAGE_ACCESS,
  type AccessDenyCode,
  type AccessMessage,
  type AccessRole,
  type AccessStatus,
  type DeviceIdentity
} from "@codesync/shared";
import type { WebsocketProvider } from "y-websocket";
import type * as vscode from "vscode";
import { storeInvitation } from "./identity.js";

type ProviderSocket = {
  onmessage: ((event: { data: unknown }) => void) | null;
  send: (data: Uint8Array) => void;
  readyState: number;
};

export interface AccessRosterEntry {
  participantId: string;
  fingerprint: string;
  displayName: string;
  role: AccessRole;
  status: AccessStatus;
}

export interface AccessSnapshot {
  role?: AccessRole;
  participantId?: string;
  fingerprint?: string;
  invitation?: string;
  status: "idle" | "challenging" | "pending" | "admitted" | "denied";
  deniedReason?: string;
  denyCode?: AccessDenyCode;
  pending: AccessRosterEntry[];
  roster: AccessRosterEntry[];
}

type AccessListener = () => void;

/**
 * Signs a fresh server challenge with the device private key and never
 * treats a display name as identity. y-websocket ignores unknown types,
 * so this wraps `provider.ws.onmessage` the same way locks do.
 */
export class AccessController {
  private readonly wrapped = new WeakSet<object>();
  private readonly listeners = new Set<AccessListener>();
  private provider: WebsocketProvider | undefined;
  private statusHandler: ((event: { status: string }) => void) | undefined;
  private admittedWaiters: {
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];
  private snapshot: AccessSnapshot = emptySnapshot();
  invitation: string;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly identity: DeviceIdentity,
    private readonly sessionId: string,
    private readonly displayName: string,
    invitation: string
  ) {
    this.invitation = invitation;
  }

  get state(): AccessSnapshot {
    return this.snapshot;
  }

  get isHost(): boolean {
    return this.snapshot.role === "host";
  }

  get isAdmitted(): boolean {
    return this.snapshot.status === "admitted";
  }

  onChange(listener: AccessListener): { dispose: () => void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      }
    };
  }

  attach(provider: WebsocketProvider): void {
    this.detachSocket();
    this.provider = provider;
    this.statusHandler = (event: { status: string }) => {
      if (event.status === "connected") {
        if (this.snapshot.status === "denied") {
          this.haltReconnect();
          return;
        }
        this.snapshot = {
          ...this.snapshot,
          status:
            this.snapshot.status === "admitted" ? "challenging" : this.snapshot.status
        };
        this.hookSocket();
      }
    };
    provider.on("status", this.statusHandler);
    this.hookSocket();
  }

  detach(): void {
    this.detachSocket();
    this.rejectWaiters(new Error("Left the session before access was granted."));
    this.snapshot = emptySnapshot();
    this.emit();
  }

  waitUntilAdmitted(timeoutMs: number): Promise<void> {
    if (this.snapshot.status === "admitted") {
      return Promise.resolve();
    }
    if (this.snapshot.status === "denied") {
      const failure = classifyAccessFailure(
        this.snapshot.deniedReason,
        this.snapshot.denyCode
      );
      return Promise.reject(new Error(failure.userMessage));
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        }
      };
      timer = setTimeout(() => {
        this.admittedWaiters = this.admittedWaiters.filter((item) => item !== waiter);
        reject(
          new Error(
            "Timed out waiting for host approval. Project data was not downloaded."
          )
        );
      }, timeoutMs);
      this.admittedWaiters.push(waiter);
    });
  }

  approve(participantId: string): void {
    this.send({ type: "approve", participantId });
  }

  deny(participantId: string): void {
    this.send({ type: "deny", participantId });
  }

  revoke(participantId: string): void {
    this.send({ type: "revoke", participantId });
  }

  rotateInvitation(): void {
    this.send({ type: "rotate-invite" });
  }

  private hookSocket(): void {
    const ws = providerSocket(this.provider);
    if (!ws || this.wrapped.has(ws)) {
      return;
    }
    this.wrapped.add(ws);
    const previous = ws.onmessage;
    ws.onmessage = (event: { data: unknown }) => {
      const data = toBytes(event.data);
      if (data && peekMessageType(data) === MESSAGE_ACCESS) {
        const message = decodeAccessMessage(data);
        if (message) {
          this.onAccessMessage(message);
        }
        return;
      }
      if (typeof previous === "function") {
        previous.call(ws, event);
      }
    };
  }

  private onAccessMessage(message: AccessMessage): void {
    if (message.type === "challenge") {
      if (this.snapshot.status === "denied") {
        this.haltReconnect();
        return;
      }
      this.snapshot = { ...this.snapshot, status: "challenging" };
      this.send({
        type: "hello",
        publicKey: encodePublicKey(this.identity.publicKeySpki),
        signature: signAccessChallenge(
          this.identity.privateKeyPkcs8,
          this.sessionId,
          message.nonce
        ),
        nonce: message.nonce,
        displayName: this.displayName,
        invitation: this.invitation
      });
      this.emit();
      return;
    }
    if (message.type === "admitted") {
      this.snapshot = {
        ...this.snapshot,
        status: "admitted",
        role: message.role,
        participantId: message.participantId,
        fingerprint: message.fingerprint,
        invitation: message.invitation ?? this.snapshot.invitation,
        deniedReason: undefined
      };
      if (message.invitation) {
        this.invitation = message.invitation;
        void storeInvitation(this.secrets, this.sessionId, message.invitation);
      }
      this.resolveWaiters();
      this.emit();
      return;
    }
    if (message.type === "pending") {
      this.snapshot = {
        ...this.snapshot,
        status: "pending",
        participantId: message.participantId,
        fingerprint: message.fingerprint
      };
      this.emit();
      return;
    }
    if (message.type === "denied") {
      const failure = classifyAccessFailure(message.reason, message.code);
      this.snapshot = {
        ...this.snapshot,
        status: "denied",
        deniedReason: failure.userMessage,
        denyCode: failure.kind === "revoked" ||
          failure.kind === "denied" ||
          failure.kind === "invalid-invitation" ||
          failure.kind === "auth"
          ? failure.kind
          : message.code
      };
      this.haltReconnect();
      this.rejectWaiters(new Error(failure.userMessage));
      this.emit();
      return;
    }
    if (message.type === "request") {
      const pending = this.snapshot.pending.filter(
        (item) => item.participantId !== message.participantId
      );
      pending.push({
        participantId: message.participantId,
        fingerprint: message.fingerprint,
        displayName: message.displayName,
        role: "collaborator",
        status: "pending"
      });
      this.snapshot = { ...this.snapshot, pending };
      this.emit();
      return;
    }
    if (message.type === "invite") {
      this.invitation = message.token;
      this.snapshot = { ...this.snapshot, invitation: message.token };
      void storeInvitation(this.secrets, this.sessionId, message.token);
      this.emit();
      return;
    }
    if (message.type === "roster") {
      this.snapshot = {
        ...this.snapshot,
        roster: message.participants,
        pending: message.participants.filter((item) => item.status === "pending")
      };
      this.emit();
      return;
    }
  }

  private haltReconnect(): void {
    try {
      this.provider?.disconnect();
    } catch {
      // Provider may already be closing.
    }
  }

  private send(message: AccessMessage): void {
    const ws = providerSocket(this.provider);
    if (!ws || ws.readyState !== 1) {
      return;
    }
    ws.send(encodeAccessMessage(message));
  }

  private resolveWaiters(): void {
    const waiters = this.admittedWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.resolve();
    }
  }

  private rejectWaiters(error: Error): void {
    const waiters = this.admittedWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }

  private detachSocket(): void {
    if (this.provider && this.statusHandler) {
      this.provider.off("status", this.statusHandler);
    }
    this.provider = undefined;
    this.statusHandler = undefined;
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function emptySnapshot(): AccessSnapshot {
  return {
    status: "idle",
    pending: [],
    roster: []
  };
}

function providerSocket(
  provider: WebsocketProvider | undefined
): ProviderSocket | null {
  if (!provider) {
    return null;
  }
  return (provider as unknown as { ws?: ProviderSocket }).ws ?? null;
}

function toBytes(data: unknown): Uint8Array | null {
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
