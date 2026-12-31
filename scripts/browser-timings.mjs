#!/usr/bin/env node
// Refreshes packages/browser/test/shard-timings.json, the seconds each browser test file takes,
// which CI uses to split the suite into parts that take about as long (shard-sequencer.ts).
// CI on main keeps a Vitest JSON report of each Linux part as an artifact (ci.yml):
//
//   dir=$(mktemp -d)
//   gh run download <ci run of main> --pattern 'browser-timings-*' --dir "$dir"
//   node scripts/browser-timings.mjs "$dir"/*/timings.json
//
// macOS splits by its own timings, shard-timings-macos.json. The nightly's macos job keeps the
// same report of each of its parts, and --macos writes them there:
//
//   gh run download <nightly ci run> --pattern 'browser-timings-*' --dir "$dir"
//   node scripts/browser-timings.mjs --macos "$dir"/*/timings.json
//
// A file in several reports gets the mean. A file in no report keeps its old timing, and a file
// that no longer exists is dropped.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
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

/** The timings file to write (macOS's with --macos first) and the reports to read. */
export function parseArgs(args) {
  const macos = args[0] === "--macos";
  const paths = macos ? args.slice(1) : args;
  if (!paths.length) throw new Error("usage: browser-timings.mjs [--macos] <vitest json report>...");
  return { target: macos ? MACOS_TIMINGS : TIMINGS, paths };
}

function main(args) {
  const { target, paths } = parseArgs(args);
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
