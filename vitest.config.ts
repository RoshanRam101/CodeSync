import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@codesync/shared": path.resolve(__dirname, "packages/shared/src/index.ts"),
      "@codesync/sync-server": path.resolve(
        __dirname,
        "apps/sync-server/src/index.ts"
      )
    }
  },
  test: {
    environment: "node",
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "tests/**/*.test.ts"
    ],
    testTimeout: 20_000,
    hookTimeout: 60_000
  }
});
