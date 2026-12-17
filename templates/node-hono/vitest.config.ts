import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: "/tmp/vitest-cache",
  test: {
    // The source mount is read-only, so the on-disk module cache cannot be created.
    fsModuleCache: false,
    environment: "node",
    // Child-process cases wait on real signals and sockets (each wait is bounded at 15s inside the test).
    testTimeout: 30_000,
    // Compiles the test-only child entries (test/children.json) once; a no-op while the list is empty.
    globalSetup: ["test/global_setup.ts"],
    include: ["appplatform/tests/**/*.test.ts", "app/tests/**/*.test.ts"],
    exclude: ["**/*.live.test.ts", "**/node_modules/**"],
  },
});
