import type { AccessRecord } from "@codesync/shared";
import type { DocumentStore } from "./store.js";

/** In-memory store for protocol tests. Production always uses PostgreSQL. */
export class MemoryDocumentStore implements DocumentStore {
  readonly kind = "memory" as const;
  private readonly snapshots = new Map<string, Uint8Array>();
  private readonly access = new Map<string, AccessRecord>();

  async load(sessionId: string): Promise<Uint8Array | null> {
    return this.snapshots.get(sessionId) ?? null;
  }

  async save(
    sessionId: string,
    state: Uint8Array,
    _contentPreview: string,
    _kind?: "file" | "project"
  ): Promise<void> {
    this.snapshots.set(sessionId, Uint8Array.from(state));
  }

  async loadAccess(sessionId: string): Promise<AccessRecord | null> {
    const record = this.access.get(sessionId);
    return record ? cloneAccess(record) : null;
  }

  async saveAccess(sessionId: string, record: AccessRecord): Promise<void> {
    this.access.set(sessionId, cloneAccess(record));
  }

  async ping(): Promise<void> {
    return;
  }

  async close(): Promise<void> {
    this.snapshots.clear();
    this.access.clear();
  }
}

function cloneAccess(record: AccessRecord): AccessRecord {
  return {
    hostParticipantId: record.hostParticipantId,
    invitationHash: record.invitationHash,
    invitationGeneration: record.invitationGeneration,
    participants: record.participants.map((item) => ({ ...item }))
  };
}
