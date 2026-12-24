import { DEFAULT_HOST, DEFAULT_PORT } from "@codesync/shared";
import { startSyncServer } from "./server.js";

const port = Number(process.env.PORT ?? DEFAULT_PORT);
const host = process.env.HOST ?? DEFAULT_HOST;

const server = await startSyncServer({ host, port });

const shutdown = async () => {
  console.log("[codesync] shutting down");
  await server.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
