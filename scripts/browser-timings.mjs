#!/usr/bin/env node
// Refreshes packages/browser/test/shard-timings.json, the seconds each browser test file takes,
// which CI uses to split the suite into parts that take about as long (shard-sequencer.ts).
// CI on main keeps a Vitest JSON report of each Linux part as an artifact (ci.yml):
//
//   dir=$(mktemp -d)
//   gh run download <ci run of main> --pattern 'browser-timings-*' --dir "$dir"
//   node scripts/browser-timings.mjs "$dir"/*/timings.json
//
// A file in several reports gets the mean. A file in no report keeps its old timing, and a file
// that no longer exists is dropped.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG = fileURLToPath(new URL("../packages/browser/", import.meta.url));
export const TIMINGS = join(PKG, "test", "shard-timings.json");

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

function main(paths) {
  if (!paths.length) throw new Error("usage: browser-timings.mjs <vitest json report>...");
  const reports = paths.map((path) => JSON.parse(readFileSync(path, "utf8")));
  const old = existsSync(TIMINGS) ? JSON.parse(readFileSync(TIMINGS, "utf8")) : {};
  const merged = mergeTimings(reports, old, (key) => existsSync(join(PKG, key)));
  writeFileSync(TIMINGS, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`${Object.keys(merged).length} files in ${relative(process.cwd(), TIMINGS)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`browser-timings: ${error.message}`);
    process.exit(1);
  }
}
