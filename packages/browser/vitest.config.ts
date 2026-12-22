import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A throwaway HOME for the whole run that fails the run if anything lands in it, and one
    // build of dist/ before any file starts the server from it.
    globalSetup: ["test/helpers/global-setup.ts", "test/helpers/build-dist.ts"],
    // One retry for the tests in scripts/flake-quarantine.json only; the rest get none.
    setupFiles: ["../../scripts/flake-quarantine-setup.mjs"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: "forks",
    // Most files here start a real Chrome. On a CI runner (3 cores on macOS) one Chrome per core
    // starves them all and turns action timeouts into failures, so CI runs two files at a time.
    maxWorkers: process.env.CI ? 2 : undefined,
    // On a pull request CI splits these files across its Linux lines (`TURNO_BROWSER_SHARD`, such
    // as "2/3"). Set here and not in the package script, whose shell syntax Windows does not run.
    // Vitest reads `shard` from the config although its type leaves it to the command line; were
    // it ever ignored, each line would run every file, which is slower and misses nothing.
    ...(process.env.TURNO_BROWSER_SHARD && { shard: process.env.TURNO_BROWSER_SHARD, passWithNoTests: true }),
  },
});
