import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A throwaway HOME for the whole run that fails the run if anything lands in it.
    globalSetup: ["test/helpers/global-setup.ts"],
    // One retry for the tests in scripts/flake-quarantine.json only; the rest get none.
    setupFiles: ["../../scripts/flake-quarantine-setup.mjs"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: "forks",
  },
});
