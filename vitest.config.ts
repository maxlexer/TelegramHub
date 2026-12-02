import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // PGlite boots a real Postgres in WASM; the first boot on Windows can be slow.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
