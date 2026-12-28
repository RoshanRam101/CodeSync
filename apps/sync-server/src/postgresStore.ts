import { redactSecrets, type AccessRecord } from "@codesync/shared";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { DocumentStore } from "./store.js";

const { Pool } = pg;

export class PostgresDocumentStore implements DocumentStore {
  readonly kind = "postgres" as const;

  private constructor(private readonly pool: pg.Pool) {}

  static async connect(
    databaseUrl: string,
    options?: { retries?: number; retryDelayMs?: number }
  ): Promise<PostgresDocumentStore> {
    if (!databaseUrl.trim()) {
      throw new Error("DATABASE_URL is required");
    }

    const retries = options?.retries ?? 0;
    const retryDelayMs = options?.retryDelayMs ?? 500;
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await PostgresDocumentStore.connectOnce(databaseUrl);
      } catch (error) {
        lastError = error;
        if (attempt === retries) {
          break;
        }
        console.warn(
          `[codesync] PostgreSQL connect attempt ${attempt + 1} failed; retrying`
        );
        await sleep(retryDelayMs);
      }
    }

    throw new Error(
      `PostgreSQL is unavailable. Check DATABASE_URL, network access, TLS (sslmode), and that the database is running. ${errorMessage(lastError)}`
    );
  }

  private static async connectOnce(
    databaseUrl: string
  ): Promise<PostgresDocumentStore> {
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 10,
      connectionTimeoutMillis: 8_000
    });

    try {
      await pool.query("SELECT 1");
      await runMigrations(pool);
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }

    console.log("[codesync] connected to PostgreSQL");
    return new PostgresDocumentStore(pool);
  }

  async load(sessionId: string): Promise<Uint8Array | null> {
    const result = await this.pool.query<{ yjs_state: Buffer }>(
      "SELECT yjs_state FROM sessions WHERE session_id = $1",
      [sessionId]
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return new Uint8Array(row.yjs_state);
  }

  async save(
    sessionId: string,
    state: Uint8Array,
    contentPreview: string,
    kind: "file" | "project" = "file"
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO sessions (session_id, yjs_state, content_preview, session_kind, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (session_id) DO UPDATE SET
         yjs_state = EXCLUDED.yjs_state,
         content_preview = EXCLUDED.content_preview,
         session_kind = EXCLUDED.session_kind,
         updated_at = NOW()`,
      [sessionId, Buffer.from(state), contentPreview, kind]
    );
  }

  async loadAccess(sessionId: string): Promise<AccessRecord | null> {
    const access = await this.pool.query<{
      host_participant_id: string | null;
      invitation_hash: string | null;
      invitation_generation: number;
    }>(
      `SELECT host_participant_id, invitation_hash, invitation_generation
       FROM session_access WHERE session_id = $1`,
      [sessionId]
    );
    const row = access.rows[0];
    if (!row) {
      return null;
    }
    const participants = await this.pool.query<{
      participant_id: string;
      public_key: string;
      fingerprint: string;
      display_name: string;
      role: "host" | "collaborator";
      status: "approved" | "pending" | "revoked" | "denied";
      updated_at: Date;
    }>(
      `SELECT participant_id, public_key, fingerprint, display_name, role, status, updated_at
       FROM session_participants WHERE session_id = $1`,
      [sessionId]
    );
    return {
      hostParticipantId: row.host_participant_id,
      invitationHash: row.invitation_hash,
      invitationGeneration: row.invitation_generation,
      participants: participants.rows.map((item) => ({
        participantId: item.participant_id,
        publicKey: item.public_key,
        fingerprint: item.fingerprint,
        displayName: item.display_name,
        role: item.role,
        status: item.status,
        updatedAt: item.updated_at.getTime()
      }))
    };
  }

  async saveAccess(sessionId: string, record: AccessRecord): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO session_access (
           session_id, host_participant_id, invitation_hash, invitation_generation, updated_at
         ) VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (session_id) DO UPDATE SET
           host_participant_id = EXCLUDED.host_participant_id,
           invitation_hash = EXCLUDED.invitation_hash,
           invitation_generation = EXCLUDED.invitation_generation,
           updated_at = NOW()`,
        [
          sessionId,
          record.hostParticipantId,
          record.invitationHash,
          record.invitationGeneration
        ]
      );
      await client.query(
        "DELETE FROM session_participants WHERE session_id = $1",
        [sessionId]
      );
      for (const participant of record.participants) {
        await client.query(
          `INSERT INTO session_participants (
             session_id, participant_id, public_key, fingerprint, display_name,
             role, status, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8 / 1000.0))`,
          [
            sessionId,
            participant.participantId,
            participant.publicKey,
            participant.fingerprint,
            participant.displayName,
            participant.role,
            participant.status,
            participant.updatedAt
          ]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

async function runMigrations(pool: pg.Pool): Promise<void> {
  const migrationsDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "migrations"
  );
  const files = (await fs.readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(73164208)");
    try {
      for (const file of files) {
        const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
        await client.query(sql);
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock(73164208)");
    }
  } finally {
    client.release();
  }
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
