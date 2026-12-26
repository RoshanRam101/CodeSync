import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { loadRuntimeConfig, redactSecrets } from "@codesync/shared";
import { PostgresDocumentStore } from "./postgresStore.js";
import { startSyncServer } from "./server.js";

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

const { config } = parsed;
if (!config.databaseUrl) {
  console.error("[codesync] DATABASE_URL is required");
  process.exit(1);
}

if (config.environment === "production" && !config.publicWsUrl) {
  console.warn(
    "[codesync] PUBLIC_WS_URL is unset. Clients must be configured with the TLS-terminated wss:// URL separately."
  );
}

console.log(
  `[codesync] starting env=${config.environment} bind=${config.host}:${config.port} advertised=${config.advertisedWsUrl}`
);

const store = await PostgresDocumentStore.connect(config.databaseUrl, {
  retries: config.dbConnectRetries,
  retryDelayMs: config.dbConnectRetryMs
});
const server = await startSyncServer({
  host: config.host,
  port: config.port,
  store,
  publicWsUrl: config.publicWsUrl,
  environment: config.environment
});

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`[codesync] ${signal} received; draining sessions`);
  try {
    await server.close();
    await store.close();
    process.exit(0);
  } catch (error) {
    console.error(
      "[codesync] shutdown failed",
      redactSecrets(error instanceof Error ? error.message : String(error))
    );
    process.exit(1);
  }
};

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
