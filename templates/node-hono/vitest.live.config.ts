import { defineConfig } from "vitest/config";

// The live suite: needs a real Redis (TLIVE_ADDR and friends), so the default config excludes it.
export default defineConfig({
  cacheDir: "/tmp/vitest-cache",
  test: {
    fsModuleCache: false,
    environment: "node",
    include: ["appplatform/tests/**/*.live.test.ts"],
    exclude: ["**/node_modules/**"],
    testTimeout: 20_000,
  },
});
