import { defineConfig } from "vitest/config";
import { isWorkerReportRace } from "./src/worker-report-race.js";
import { DurationSequencer } from "./test/helpers/shard-sequencer.js";

// CI on main sets this to keep each file's duration (scripts/browser-timings.mjs reads it). Vitest
// adds the github-actions reporter itself only when no reporter is set, so it is listed here too.
const timings = process.env.TURNO_BROWSER_TIMINGS;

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
    // CI runs these files in parts on runners of their own (`TURNO_BROWSER_SHARD`, such as "2/6"),
    // split by how long each file takes (test/helpers/shard-sequencer.ts). Set here and not in the
    // package script, whose shell syntax Windows does not run. Vitest reads `shard` from the config
    // although its type leaves it to the command line; were it ever ignored, each part would run
    // every file, which is slower and misses nothing.
    ...(process.env.TURNO_BROWSER_SHARD && { shard: process.env.TURNO_BROWSER_SHARD, passWithNoTests: true }),
    sequence: { sequencer: DurationSequencer },
    // Patchright's failed report of a service worker (`worker-report-race.ts`), as when a browser closes:
    // any file whose Chrome closes while one of Chrome's own extension workers starts can raise it.
    // The server drops it too; every other unhandled error still fails the run.
    onUnhandledError: (error) => !isWorkerReportRace(error),
    ...(timings && {
      reporters: [
        "default",
        ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []),
        ["json", { outputFile: timings }],
      ],
    }),
  },
});
