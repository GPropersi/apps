import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Build output lands in app/static, which the FastAPI app serves. The dev proxy targets the dev server on :8080.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "../app/static",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": "http://localhost:8080",
      "/healthz": "http://localhost:8080",
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    // vitest blanks CSS imports by default; styles.test.ts reads styles.css?raw to check the combobox rules.
    css: { include: /styles\.css/ },
    restoreMocks: true,
    unstubEnvs: true,
  },
});
