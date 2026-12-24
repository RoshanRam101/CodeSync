export interface DocumentStore {
  readonly kind: "memory" | "postgres";
  load(sessionId: string): Promise<Uint8Array | null>;
  save(
    sessionId: string,
    state: Uint8Array,
    contentPreview: string,
    kind?: "file" | "project"
  ): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export const RESTORE_ORIGIN = "codesync-restore";
