import type { DocumentStore } from "./store.js";

/** In-memory store for protocol tests. Production always uses PostgreSQL. */
export class MemoryDocumentStore implements DocumentStore {
  readonly kind = "memory" as const;
  private readonly snapshots = new Map<string, Uint8Array>();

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

  async ping(): Promise<void> {
    return;
  }

  async close(): Promise<void> {
    this.snapshots.clear();
  }
}
