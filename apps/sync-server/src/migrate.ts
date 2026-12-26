import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { loadRuntimeConfig } from "@codesync/shared";
import { PostgresDocumentStore } from "./postgresStore.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.."
);
loadEnv({ path: path.join(repoRoot, ".env") });

const parsed = loadRuntimeConfig(process.env, { requireDatabase: true });
if (!parsed.ok) {
  console.error("[codesync] invalid configuration:");
  for (const error of parsed.errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

if (!parsed.config.databaseUrl) {
  console.error("[codesync] DATABASE_URL is required");
  process.exit(1);
}

const store = await PostgresDocumentStore.connect(parsed.config.databaseUrl, {
  retries: parsed.config.dbConnectRetries,
  retryDelayMs: parsed.config.dbConnectRetryMs
});
await store.close();
console.log("[codesync] migrations applied");
