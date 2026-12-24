import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { PostgresDocumentStore } from "./postgresStore.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.."
);
loadEnv({ path: path.join(repoRoot, ".env") });

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL is required. Copy .env.example to .env and start PostgreSQL with `docker compose up -d`."
  );
}

const store = await PostgresDocumentStore.connect(databaseUrl);
await store.close();
console.log("[codesync] migrations applied");
