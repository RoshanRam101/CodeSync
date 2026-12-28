import { describe, expect, it } from "vitest";
import {
  decodeAccessMessage,
  encodeAccessMessage,
  encodePublicKey,
  fingerprintFromPublicKey,
  generateDeviceIdentity,
  generateInvitationToken,
  generateNonce,
  hashInvitationToken,
  isValidInvitationToken,
  participantIdFromPublicKey,
  signAccessChallenge,
  verifyAccessChallenge
} from "./access.js";

describe("device identity", () => {
  it("derives a stable participant id and fingerprint from the public key", () => {
    const identity = generateDeviceIdentity();
    expect(identity.participantId).toBe(
      participantIdFromPublicKey(identity.publicKeySpki)
    );
    expect(identity.fingerprint).toBe(
      fingerprintFromPublicKey(identity.publicKeySpki)
    );
    expect(identity.fingerprint).toMatch(
      /^[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/
    );
    expect(identity.participantId.startsWith("p-")).toBe(true);
  });

  it("does not treat display names as identity", () => {
    const alice = generateDeviceIdentity();
    const bob = generateDeviceIdentity();
    expect(alice.participantId).not.toBe(bob.participantId);
    expect(alice.fingerprint).not.toBe(bob.fingerprint);
  });
});

describe("challenge signatures", () => {
  it("accepts a fresh signature from the matching private key", () => {
    const identity = generateDeviceIdentity();
    const nonce = generateNonce();
    const signature = signAccessChallenge(
      identity.privateKeyPkcs8,
      "cs-session1",
      nonce
    );
    expect(
      verifyAccessChallenge(
        identity.publicKeySpki,
        "cs-session1",
        nonce,
        signature
      )
    ).toBe(true);
  });

  it("rejects replayed signatures on a different nonce or session", () => {
    const identity = generateDeviceIdentity();
    const signature = signAccessChallenge(
      identity.privateKeyPkcs8,
      "cs-session1",
      "nonce-a"
    );
    expect(
      verifyAccessChallenge(
        identity.publicKeySpki,
        "cs-session1",
        "nonce-b",
        signature
      )
    ).toBe(false);
    expect(
      verifyAccessChallenge(
        identity.publicKeySpki,
        "cs-session2",
        "nonce-a",
        signature
      )
    ).toBe(false);
  });

  it("rejects a signature from a different key (impersonation)", () => {
    const alice = generateDeviceIdentity();
    const mallory = generateDeviceIdentity();
    const nonce = generateNonce();
    const signature = signAccessChallenge(
      mallory.privateKeyPkcs8,
      "cs-session1",
      nonce
    );
    expect(
      verifyAccessChallenge(alice.publicKeySpki, "cs-session1", nonce, signature)
    ).toBe(false);
  });
});

describe("invitations", () => {
  it("hashes invitation tokens so the secret is not stored", () => {
    const token = generateInvitationToken();
    expect(isValidInvitationToken(token)).toBe(true);
    expect(hashInvitationToken(token)).not.toBe(token);
    expect(hashInvitationToken(token)).toBe(hashInvitationToken(token));
    expect(hashInvitationToken(`${token}x`)).not.toBe(hashInvitationToken(token));
  });
});

describe("access frames", () => {
  it("round-trips an admitted message without embedding a private key", () => {
    const identity = generateDeviceIdentity();
    const encoded = encodeAccessMessage({
      type: "admitted",
      role: "host",
      participantId: identity.participantId,
      fingerprint: identity.fingerprint,
      invitation: generateInvitationToken()
    });
    const decoded = decodeAccessMessage(encoded);
    expect(decoded?.type).toBe("admitted");
    expect(JSON.stringify(decoded)).not.toContain(
      Buffer.from(identity.privateKeyPkcs8).toString("base64")
    );
    expect(encodePublicKey(identity.publicKeySpki).length).toBeGreaterThan(32);
  });
});
