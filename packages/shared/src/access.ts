import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify
} from "node:crypto";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { sanitizeDisplayName } from "./awareness.js";
import { MESSAGE_ACCESS } from "./protocol.js";

export { MESSAGE_ACCESS };
export const MAX_ACCESS_MESSAGE_BYTES = 16_384;
export const ACCESS_CHALLENGE_TTL_MS = 120_000;
export const ACCESS_PROTOCOL_VERSION = 1;
const INVITE_PREFIX = "inv-";
const PARTICIPANT_PREFIX = "p-";

export type AccessRole = "host" | "collaborator";
export type AccessStatus = "approved" | "pending" | "revoked" | "denied";

export interface DeviceIdentity {
  publicKeySpki: Uint8Array;
  privateKeyPkcs8: Uint8Array;
  participantId: string;
  fingerprint: string;
}

export interface AccessParticipant {
  participantId: string;
  publicKey: string;
  fingerprint: string;
  displayName: string;
  role: AccessRole;
  status: AccessStatus;
  updatedAt: number;
}

export interface AccessRecord {
  hostParticipantId: string | null;
  invitationHash: string | null;
  invitationGeneration: number;
  participants: AccessParticipant[];
}

export type AccessMessage =
  | { type: "challenge"; nonce: string; expiresAt: number }
  | {
      type: "hello";
      publicKey: string;
      signature: string;
      nonce: string;
      displayName: string;
      invitation: string;
    }
  | {
      type: "admitted";
      role: AccessRole;
      participantId: string;
      fingerprint: string;
      invitation?: string;
    }
  | { type: "pending"; participantId: string; fingerprint: string; displayName: string }
  | { type: "denied"; reason: string }
  | {
      type: "request";
      participantId: string;
      fingerprint: string;
      displayName: string;
    }
  | { type: "approve"; participantId: string }
  | { type: "deny"; participantId: string }
  | { type: "revoke"; participantId: string }
  | { type: "rotate-invite" }
  | {
      type: "invite";
      token: string;
      generation: number;
    }
  | {
      type: "roster";
      hostParticipantId: string | null;
      participants: {
        participantId: string;
        fingerprint: string;
        displayName: string;
        role: AccessRole;
        status: AccessStatus;
      }[];
    };

export function generateDeviceIdentity(): DeviceIdentity {
  const pair = generateKeyPairSync("ed25519");
  const publicKeySpki = pair.publicKey.export({ type: "spki", format: "der" });
  const privateKeyPkcs8 = pair.privateKey.export({ type: "pkcs8", format: "der" });
  return identityFromKeys(publicKeySpki, privateKeyPkcs8);
}

export function identityFromKeys(
  publicKeySpki: Uint8Array,
  privateKeyPkcs8: Uint8Array
): DeviceIdentity {
  return {
    publicKeySpki: Uint8Array.from(publicKeySpki),
    privateKeyPkcs8: Uint8Array.from(privateKeyPkcs8),
    participantId: participantIdFromPublicKey(publicKeySpki),
    fingerprint: fingerprintFromPublicKey(publicKeySpki)
  };
}

export function participantIdFromPublicKey(publicKeySpki: Uint8Array): string {
  return `${PARTICIPANT_PREFIX}${sha256Hex(publicKeySpki).slice(0, 32)}`;
}

export function fingerprintFromPublicKey(publicKeySpki: Uint8Array): string {
  const hex = sha256Hex(publicKeySpki).slice(0, 20).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}`;
}

export function encodePublicKey(publicKeySpki: Uint8Array): string {
  return Buffer.from(publicKeySpki).toString("base64");
}

export function decodePublicKey(value: string): Uint8Array | null {
  try {
    const bytes = Uint8Array.from(Buffer.from(value, "base64"));
    if (bytes.byteLength < 32 || bytes.byteLength > 128) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

export function generateInvitationToken(): string {
  const bytes = randomHex(32);
  return `${INVITE_PREFIX}${bytes}`;
}

export function isValidInvitationToken(token: string): boolean {
  return /^inv-[0-9a-f]{64}$/.test(token.trim());
}

export function hashInvitationToken(token: string): string {
  return sha256Hex(Buffer.from(token.trim(), "utf8"));
}

export function accessChallengePayload(sessionId: string, nonce: string): Buffer {
  return Buffer.from(
    `CODESYNC-ACCESS-v${ACCESS_PROTOCOL_VERSION}\n${sessionId}\n${nonce}`,
    "utf8"
  );
}

export function signAccessChallenge(
  privateKeyPkcs8: Uint8Array,
  sessionId: string,
  nonce: string
): string {
  const signature = sign(
    null,
    accessChallengePayload(sessionId, nonce),
    { key: Buffer.from(privateKeyPkcs8), format: "der", type: "pkcs8" }
  );
  return signature.toString("base64");
}

export function verifyAccessChallenge(
  publicKeySpki: Uint8Array,
  sessionId: string,
  nonce: string,
  signatureB64: string
): boolean {
  try {
    const signature = Buffer.from(signatureB64, "base64");
    if (signature.byteLength === 0 || signature.byteLength > 128) {
      return false;
    }
    return verify(
      null,
      accessChallengePayload(sessionId, nonce),
      { key: Buffer.from(publicKeySpki), format: "der", type: "spki" },
      signature
    );
  } catch {
    return false;
  }
}

export function generateNonce(): string {
  return randomHex(32);
}

export function emptyAccessRecord(): AccessRecord {
  return {
    hostParticipantId: null,
    invitationHash: null,
    invitationGeneration: 0,
    participants: []
  };
}

export function encodeAccessMessage(message: AccessMessage): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_ACCESS);
  encoding.writeVarString(encoder, JSON.stringify(message));
  return encoding.toUint8Array(encoder);
}

export function decodeAccessMessage(data: Uint8Array): AccessMessage | null {
  if (data.byteLength === 0 || data.byteLength > MAX_ACCESS_MESSAGE_BYTES) {
    return null;
  }
  try {
    const decoder = decoding.createDecoder(data);
    const type = decoding.readVarUint(decoder);
    if (type !== MESSAGE_ACCESS) {
      return null;
    }
    const raw = decoding.readVarString(decoder);
    const parsed = JSON.parse(raw) as AccessMessage;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function sanitizeAccessName(name: string): string {
  return sanitizeDisplayName(name) ?? "Collaborator";
}

export function publicKeyMatchesId(
  publicKeySpki: Uint8Array,
  participantId: string
): boolean {
  return participantIdFromPublicKey(publicKeySpki) === participantId;
}

function sha256Hex(value: Uint8Array | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}
