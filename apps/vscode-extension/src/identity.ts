import {
  generateDeviceIdentity,
  identityFromKeys,
  type DeviceIdentity
} from "@codesync/shared";
import type * as vscode from "vscode";

export const DEVICE_IDENTITY_SECRET = "codesync.deviceIdentity.v1";

export const IDENTITY_WARNING =
  "A CodeSync fingerprint identifies this device's key, not a person. Display names can be copied. If the project is confidential, confirm the participant through a trusted channel (in person, a phone call, or another channel you already trust) before approving.";

export function invitationSecretKey(sessionId: string): string {
  return `codesync.invitation.${sessionId}`;
}

export async function loadOrCreateDeviceIdentity(
  secrets: vscode.SecretStorage
): Promise<DeviceIdentity> {
  const existing = await secrets.get(DEVICE_IDENTITY_SECRET);
  if (existing) {
    const parsed = JSON.parse(existing) as {
      publicKey?: string;
      privateKey?: string;
    };
    if (parsed.publicKey && parsed.privateKey) {
      return identityFromKeys(
        Buffer.from(parsed.publicKey, "base64"),
        Buffer.from(parsed.privateKey, "base64")
      );
    }
  }
  const identity = generateDeviceIdentity();
  await secrets.store(
    DEVICE_IDENTITY_SECRET,
    JSON.stringify({
      publicKey: Buffer.from(identity.publicKeySpki).toString("base64"),
      privateKey: Buffer.from(identity.privateKeyPkcs8).toString("base64")
    })
  );
  return identity;
}

export async function loadStoredInvitation(
  secrets: vscode.SecretStorage,
  sessionId: string
): Promise<string | undefined> {
  return secrets.get(invitationSecretKey(sessionId));
}

export async function storeInvitation(
  secrets: vscode.SecretStorage,
  sessionId: string,
  token: string
): Promise<void> {
  await secrets.store(invitationSecretKey(sessionId), token);
}

export async function clearStoredInvitation(
  secrets: vscode.SecretStorage,
  sessionId: string
): Promise<void> {
  await secrets.delete(invitationSecretKey(sessionId));
}
