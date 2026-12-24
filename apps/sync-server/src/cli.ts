import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { DEFAULT_HOST, DEFAULT_PORT } from "@codesync/shared";
import { PostgresDocumentStore } from "./postgresStore.js";
import { startSyncServer } from "./server.js";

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

const port = Number(process.env.PORT ?? DEFAULT_PORT);
const host = process.env.HOST ?? DEFAULT_HOST;
const store = await PostgresDocumentStore.connect(databaseUrl);
const server = await startSyncServer({ host, port, store });

const shutdown = async () => {
  console.log("[codesync] shutting down");
  await server.close();
  await store.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
