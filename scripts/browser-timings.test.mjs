import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mergeTimings } from "./browser-timings.mjs";

const PKG = fileURLToPath(new URL("../packages/browser/", import.meta.url));
const result = (file, seconds) => ({ name: join(PKG, file), startTime: 1_000, endTime: 1_000 + seconds * 1000 });

test("timings: the mean of the reports, old timings kept for unreported files, missing files dropped", () => {
  const reports = [
    { testResults: [result("test/a.test.ts", 10), result("test/b.test.ts", 0.2)] },
    { testResults: [result("test/a.test.ts", 20)] },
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
        { name: join(PKG, "..", "turno", "test", "x.test.ts"), startTime: 0, endTime: 5_000 },
        { name: join(PKG, "test", "y.test.ts"), startTime: 0 },
      ],
    },
  ];
  assert.deepEqual(
    mergeTimings(reports, {}, () => true),
    {},
  );
});
