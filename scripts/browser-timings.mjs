#!/usr/bin/env node
// Refreshes packages/browser/test/shard-timings.json, the seconds each browser test file takes,
// which CI uses to split the suite into parts that take about as long (shard-sequencer.ts).
// CI on main keeps a Vitest JSON report of each Linux part as an artifact (ci.yml). Download
// several runs of main, each to a folder of its own:
//
//   dir=$(mktemp -d)
//   for run in <ci runs of main>; do gh run download "$run" --pattern 'browser-timings-*' --dir "$dir/$run"; done
//   node scripts/browser-timings.mjs "$dir"/*/*/timings.json
//
// macOS splits by its own timings, shard-timings-macos.json. The nightly's macos job keeps the
// same report of each of its parts, and --macos writes them there, from several nightlies:
//
//   for run in <nightly ci runs>; do gh run download "$run" --pattern 'browser-timings-*' --dir "$dir/$run"; done
//   node scripts/browser-timings.mjs --macos "$dir"/*/*/timings.json
//
// A file in several reports gets the mean. A file in no report keeps its old timing, and a file
// that no longer exists is dropped.
//
// One run gives each file a single sample per Node line (on macOS a single sample, as each file
// runs once there), which would replace a mean of many. A run's download holds one
// browser-timings-<n> folder per part, so the script warns when no part's folder appears twice:
// the reports of one run. For --macos, take only nightlies that ran on GitHub's Intel runner
// (MACOS_RUNNER unset), the runner the scoped check uses: a nightly on the self-hosted Mac
// (MACOS_RUNNER=air) times Apple silicon. The first macOS file was read from log lines and these
// come from Vitest's report, so a refresh should cover every file, not a few.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG = fileURLToPath(new URL("../packages/browser/", import.meta.url));
export const TIMINGS = join(PKG, "test", "shard-timings.json");
export const MACOS_TIMINGS = join(PKG, "test", "shard-timings-macos.json");

// A report names each file by its absolute path on the runner that wrote it (/home/runner/work/...
// or D:\a\...), so the key is the test/ path that follows packages/browser/ in it.
const IN_PACKAGE = /(?:^|\/)packages\/browser\/(test\/.+)$/;

/** Seconds per file key (`test/x.test.ts`) from Vitest JSON reports, merged into `old`. */
export function mergeTimings(reports, old, exists) {
  const seen = new Map();
  for (const report of reports) {
    for (const { name, startTime, endTime } of report.testResults ?? []) {
      const key = IN_PACKAGE.exec(String(name).replaceAll("\\", "/"))?.[1];
      if (!key || !Number.isFinite(endTime - startTime)) continue;
      seen.set(key, [...(seen.get(key) ?? []), (endTime - startTime) / 1000]);
    }
  }
  const merged = {};
  for (const key of [...new Set([...Object.keys(old), ...seen.keys()])].sort()) {
    if (!exists(key)) continue;
    const runs = seen.get(key);
    merged[key] = runs ? Math.max(1, Math.round(runs.reduce((a, b) => a + b, 0) / runs.length)) : old[key];
  }
  return merged;
}

/** How many runs the reports at `paths` come from: the most times one part's folder appears. */
export function runsOf(paths) {
  const parts = new Map();
  for (const path of paths) {
    const part = basename(dirname(path));
    parts.set(part, (parts.get(part) ?? 0) + 1);
  }
  return Math.max(0, ...parts.values());
}

/** The timings file to write (macOS's with --macos first) and the reports to read. */
export function parseArgs(args) {
  const macos = args[0] === "--macos";
  const paths = macos ? args.slice(1) : args;
  if (!paths.length) throw new Error("usage: browser-timings.mjs [--macos] <vitest json report>...");
  return { target: macos ? MACOS_TIMINGS : TIMINGS, paths };
}

function main(args) {
  const { target, paths } = parseArgs(args);
  if (runsOf(paths) < 2)
    console.warn(
      "browser-timings: these reports come from one run, so each timing is a single sample. Pass the reports of several runs.",
    );
  const reports = paths.map((path) => JSON.parse(readFileSync(path, "utf8")));
  const old = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : {};
  const merged = mergeTimings(reports, old, (key) => existsSync(join(PKG, key)));
  writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`${Object.keys(merged).length} files in ${relative(process.cwd(), target)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`browser-timings: ${error.message}`);
    process.exit(1);
  }
}
