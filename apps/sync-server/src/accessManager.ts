import {
  ACCESS_CHALLENGE_TTL_MS,
  decodePublicKey,
  emptyAccessRecord,
  fingerprintFromPublicKey,
  generateInvitationToken,
  generateNonce,
  hashInvitationToken,
  isValidInvitationToken,
  participantIdFromPublicKey,
  sanitizeAccessName,
  verifyAccessChallenge,
  type AccessDenyCode,
  type AccessMessage,
  type AccessParticipant,
  type AccessRecord,
  type AccessRole
} from "@codesync/shared";
import type { WebSocket } from "ws";
import type { DocumentStore } from "./store.js";

interface SocketChallenge {
  nonce: string;
  expiresAt: number;
}

export interface AccessEffect {
  reply?: AccessMessage;
  notifyHosts?: AccessMessage;
  notifyParticipant?: { participantId: string; message: AccessMessage };
  admit?: WebSocket[];
  disconnect?: WebSocket[];
}

export class AccessManager {
  private record: AccessRecord = emptyAccessRecord();
  private readonly challenges = new Map<WebSocket, SocketChallenge>();
  private readonly identities = new Map<
    WebSocket,
    { participantId: string; role: AccessRole }
  >();
  private readonly usedNonces = new Map<string, number>();
  private persistChain: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(
    private readonly sessionId: string,
    private readonly store: DocumentStore
  ) {}

  async restore(): Promise<void> {
    const saved = await this.store.loadAccess(this.sessionId);
    this.record = saved ?? emptyAccessRecord();
    this.loaded = true;
  }

  issueChallenge(socket: WebSocket): AccessMessage {
    this.pruneNonces();
    const nonce = generateNonce();
    const expiresAt = Date.now() + ACCESS_CHALLENGE_TTL_MS;
    this.challenges.set(socket, { nonce, expiresAt });
    return { type: "challenge", nonce, expiresAt };
  }

  isApproved(socket: WebSocket): boolean {
    const identity = this.identities.get(socket);
    if (!identity) {
      return false;
    }
    return this.participant(identity.participantId)?.status === "approved";
  }

  roleFor(socket: WebSocket): AccessRole | undefined {
    const identity = this.identities.get(socket);
    if (!identity) {
      return undefined;
    }
    const record = this.participant(identity.participantId);
    if (record?.status !== "approved") {
      return undefined;
    }
    return identity.role;
  }

  participantIdFor(socket: WebSocket): string | undefined {
    return this.identities.get(socket)?.participantId;
  }

  socketsFor(participantId: string): WebSocket[] {
    const matches: WebSocket[] = [];
    for (const [socket, identity] of this.identities) {
      if (identity.participantId === participantId) {
        matches.push(socket);
      }
    }
    return matches;
  }

  hostSockets(): WebSocket[] {
    const hosts: WebSocket[] = [];
    for (const [socket, identity] of this.identities) {
      if (
        identity.role === "host" &&
        this.participant(identity.participantId)?.status === "approved"
      ) {
        hosts.push(socket);
      }
    }
    return hosts;
  }

  pendingRequests(): Extract<AccessMessage, { type: "request" }>[] {
    return this.record.participants
      .filter((item) => item.status === "pending" && item.role !== "host")
      .map((item) => ({
        type: "request" as const,
        participantId: item.participantId,
        fingerprint: item.fingerprint,
        displayName: item.displayName
      }));
  }

  roster(): AccessMessage {
    return {
      type: "roster",
      hostParticipantId: this.record.hostParticipantId,
      participants: this.record.participants.map((item) => ({
        participantId: item.participantId,
        fingerprint: item.fingerprint,
        displayName: item.displayName,
        role: item.role,
        status: item.status
      }))
    };
  }

  detach(socket: WebSocket): void {
    this.challenges.delete(socket);
    this.identities.delete(socket);
  }

  async waitForIdle(): Promise<void> {
    await this.persistChain.catch(() => undefined);
  }

  handleHello(socket: WebSocket, message: AccessMessage): AccessEffect {
    if (message.type !== "hello") {
      return denyAndClose(socket, "Unexpected access message.", "auth");
    }
    const challenge = this.challenges.get(socket);
    if (!challenge || challenge.nonce !== message.nonce) {
      return denyAndClose(socket, "Unknown or mismatched challenge.", "auth");
    }
    if (Date.now() > challenge.expiresAt) {
      this.challenges.delete(socket);
      return denyAndClose(
        socket,
        "Challenge expired. Reconnect and sign a fresh nonce.",
        "auth"
      );
    }
    const usedUntil = this.usedNonces.get(message.nonce);
    if (usedUntil && usedUntil > Date.now()) {
      return denyAndClose(socket, "Challenge nonce was already used.", "auth");
    }
    const publicKey = decodePublicKey(message.publicKey);
    if (!publicKey) {
      return denyAndClose(socket, "Invalid public key.", "auth");
    }
    if (
      !verifyAccessChallenge(
        publicKey,
        this.sessionId,
        message.nonce,
        message.signature
      )
    ) {
      return denyAndClose(socket, "Signature verification failed.", "auth");
    }

    this.usedNonces.set(message.nonce, challenge.expiresAt);
    this.challenges.delete(socket);
    const participantId = participantIdFromPublicKey(publicKey);
    const fingerprint = fingerprintFromPublicKey(publicKey);
    const displayName = sanitizeAccessName(message.displayName);
    const publicKeyB64 = message.publicKey;

    if (!this.record.hostParticipantId) {
      const invitation = generateInvitationToken();
      this.record = {
        hostParticipantId: participantId,
        invitationHash: hashInvitationToken(invitation),
        invitationGeneration: 1,
        participants: [
          {
            participantId,
            publicKey: publicKeyB64,
            fingerprint,
            displayName,
            role: "host",
            status: "approved",
            updatedAt: Date.now()
          }
        ]
      };
      this.identities.set(socket, { participantId, role: "host" });
      this.queuePersist();
      return {
        reply: {
          type: "admitted",
          role: "host",
          participantId,
          fingerprint,
          invitation
        },
        notifyHosts: this.roster(),
        admit: [socket]
      };
    }

    if (participantId === this.record.hostParticipantId) {
      this.upsertParticipant({
        participantId,
        publicKey: publicKeyB64,
        fingerprint,
        displayName,
        role: "host",
        status: "approved",
        updatedAt: Date.now()
      });
      this.identities.set(socket, { participantId, role: "host" });
      this.queuePersist();
      return {
        reply: {
          type: "admitted",
          role: "host",
          participantId,
          fingerprint
        },
        notifyHosts: this.roster(),
        admit: [socket]
      };
    }

    if (!isValidInvitationToken(message.invitation)) {
      return denyAndClose(
        socket,
        "A valid invitation is required to request access.",
        "invalid-invitation"
      );
    }
    if (
      !this.record.invitationHash ||
      hashInvitationToken(message.invitation) !== this.record.invitationHash
    ) {
      return denyAndClose(
        socket,
        "Invitation is invalid or has been rotated.",
        "invalid-invitation"
      );
    }

    const existing = this.participant(participantId);
    if (existing?.status === "revoked") {
      return denyAndClose(
        socket,
        "This participant was revoked by the host.",
        "revoked"
      );
    }
    if (existing?.status === "denied") {
      this.identities.set(socket, { participantId, role: "collaborator" });
      this.upsertParticipant({
        participantId,
        publicKey: publicKeyB64,
        fingerprint,
        displayName,
        role: "collaborator",
        status: "pending",
        updatedAt: Date.now()
      });
      this.queuePersist();
      return this.pendingEffect(socket, participantId, fingerprint, displayName);
    }
    if (existing?.status === "approved") {
      this.upsertParticipant({
        ...existing,
        publicKey: publicKeyB64,
        fingerprint,
        displayName,
        updatedAt: Date.now()
      });
      this.identities.set(socket, { participantId, role: "collaborator" });
      this.queuePersist();
      return {
        reply: {
          type: "admitted",
          role: "collaborator",
          participantId,
          fingerprint
        },
        notifyHosts: this.roster(),
        admit: [socket]
      };
    }

    this.identities.set(socket, { participantId, role: "collaborator" });
    this.upsertParticipant({
      participantId,
      publicKey: publicKeyB64,
      fingerprint,
      displayName,
      role: "collaborator",
      status: "pending",
      updatedAt: Date.now()
    });
    this.queuePersist();
    return this.pendingEffect(socket, participantId, fingerprint, displayName);
  }

  handleHostCommand(socket: WebSocket, message: AccessMessage): AccessEffect | null {
    if (this.roleFor(socket) !== "host") {
      return {
        reply: { type: "denied", reason: "Only the session host can change access." }
      };
    }
    if (message.type === "approve") {
      return this.setStatus(message.participantId, "approved");
    }
    if (message.type === "deny") {
      return this.setStatus(message.participantId, "denied");
    }
    if (message.type === "revoke") {
      return this.setStatus(message.participantId, "revoked");
    }
    if (message.type === "rotate-invite") {
      return this.rotateInvitation();
    }
    return null;
  }

  private pendingEffect(
    _socket: WebSocket,
    participantId: string,
    fingerprint: string,
    displayName: string
  ): AccessEffect {
    return {
      reply: {
        type: "pending",
        participantId,
        fingerprint,
        displayName
      },
      notifyHosts: {
        type: "request",
        participantId,
        fingerprint,
        displayName
      }
    };
  }

  private setStatus(
    participantId: string,
    status: "approved" | "denied" | "revoked"
  ): AccessEffect {
    if (participantId === this.record.hostParticipantId) {
      return {
        reply: {
          type: "denied",
          reason: "The host identity cannot be revoked this way."
        }
      };
    }
    const existing = this.participant(participantId);
    if (!existing) {
      return { reply: { type: "denied", reason: "Unknown participant." } };
    }
    this.upsertParticipant({ ...existing, status, updatedAt: Date.now() });
    this.queuePersist();
    const sockets = this.socketsFor(participantId);
    if (status === "approved") {
      return {
        notifyParticipant: {
          participantId,
          message: {
            type: "admitted",
            role: "collaborator",
            participantId,
            fingerprint: existing.fingerprint
          }
        },
        notifyHosts: this.roster(),
        admit: sockets
      };
    }
    const reason =
      status === "revoked"
        ? "The host revoked this participant."
        : "The host denied this join request.";
    const code: AccessDenyCode = status === "revoked" ? "revoked" : "denied";
    return {
      notifyParticipant: {
        participantId,
        message: { type: "denied", reason, code }
      },
      notifyHosts: this.roster(),
      disconnect: sockets
    };
  }

  private rotateInvitation(): AccessEffect {
    const token = generateInvitationToken();
    this.record.invitationHash = hashInvitationToken(token);
    this.record.invitationGeneration += 1;
    const pendingSockets: WebSocket[] = [];
    for (const participant of this.record.participants) {
      if (participant.status === "pending") {
        participant.status = "denied";
        participant.updatedAt = Date.now();
        pendingSockets.push(...this.socketsFor(participant.participantId));
      }
    }
    this.queuePersist();
    return {
      reply: {
        type: "invite",
        token,
        generation: this.record.invitationGeneration
      },
      notifyHosts: this.roster(),
      disconnect: pendingSockets
    };
  }

  private participant(id: string): AccessParticipant | undefined {
    return this.record.participants.find((item) => item.participantId === id);
  }

  private upsertParticipant(participant: AccessParticipant): void {
    const index = this.record.participants.findIndex(
      (item) => item.participantId === participant.participantId
    );
    if (index >= 0) {
      this.record.participants[index] = participant;
      return;
    }
    this.record.participants.push(participant);
  }

  private pruneNonces(): void {
    const now = Date.now();
    for (const [nonce, expiresAt] of this.usedNonces) {
      if (expiresAt <= now) {
        this.usedNonces.delete(nonce);
      }
    }
  }

  private queuePersist(): void {
    if (!this.loaded) {
      return;
    }
    const snapshot: AccessRecord = {
      hostParticipantId: this.record.hostParticipantId,
      invitationHash: this.record.invitationHash,
      invitationGeneration: this.record.invitationGeneration,
      participants: this.record.participants.map((item) => ({ ...item }))
    };
    this.persistChain = this.persistChain
      .then(() => this.store.saveAccess(this.sessionId, snapshot))
      .catch((error) => {
        console.error("[codesync] access persist failed", error);
      });
  }
}

function denyAndClose(
  socket: WebSocket,
  reason: string,
  code: AccessDenyCode
): AccessEffect {
  return {
    reply: { type: "denied", reason, code },
    disconnect: [socket]
  };
}
