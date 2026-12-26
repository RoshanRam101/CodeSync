import { redactSecrets } from "@codesync/shared";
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
  for (const file of files) {
    const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
    await pool.query(sql);
  }
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
