import assert from "node:assert/strict";
import { test } from "node:test";
import { MACOS_TIMINGS, mergeTimings, parseArgs, TIMINGS } from "./browser-timings.mjs";

// Reports come from CI runners, whose checkout is somewhere else than this one.
const LINUX = "/home/runner/work/turno/turno/packages/browser/";
const WINDOWS = "D:\\a\\turno\\turno\\packages\\browser\\";
const result = (file, seconds, root = LINUX) => ({
  name: root + (root === WINDOWS ? file.replaceAll("/", "\\") : file),
  startTime: 1_000,
  endTime: 1_000 + seconds * 1000,
});

test("timings: the mean of the reports, old timings kept for unreported files, missing files dropped", () => {
  const reports = [
    { testResults: [result("test/a.test.ts", 10), result("test/b.test.ts", 0.2)] },
    { testResults: [result("test/a.test.ts", 20, WINDOWS)] },
  ];
  const old = { "test/a.test.ts": 99, "test/c.test.ts": 7, "test/gone.test.ts": 3 };
  const merged = mergeTimings(reports, old, (key) => key !== "test/gone.test.ts");
  assert.deepEqual(merged, { "test/a.test.ts": 15, "test/b.test.ts": 1, "test/c.test.ts": 7 });
  assert.deepEqual(Object.keys(merged), Object.keys(merged).sort());
});

test("timings: results outside the browser package or without times are left out", () => {
  const reports = [
    {
      testResults: [
        { name: "/home/runner/work/turno/turno/packages/turno/test/x.test.ts", startTime: 0, endTime: 5_000 },
        { name: `${LINUX}test/y.test.ts`, startTime: 0 },
      ],
    },
  ];
  assert.deepEqual(
    mergeTimings(reports, {}, () => true),
    {},
  );
});

test("timings: --macos writes the macOS timings, and no report is an error", () => {
  assert.deepEqual(parseArgs(["a.json", "b.json"]), { target: TIMINGS, paths: ["a.json", "b.json"] });
  assert.deepEqual(parseArgs(["--macos", "a.json"]), { target: MACOS_TIMINGS, paths: ["a.json"] });
  assert.match(MACOS_TIMINGS, /shard-timings-macos\.json$/);
  assert.throws(() => parseArgs(["--macos"]), /usage/);
  assert.throws(() => parseArgs([]), /usage/);
});
