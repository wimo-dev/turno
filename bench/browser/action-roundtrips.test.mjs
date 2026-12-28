import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "./lib/action-roundtrips.mjs";

test("action measurements use nearest-rank percentiles and retain command counts", () => {
  const result = summarize([
    { ms: 9, cdp: 3 },
    { ms: 2, cdp: 1 },
    { ms: 5, cdp: 2 },
    { ms: 3, cdp: 2 },
  ]);
  assert.deepEqual(result, { samples: 4, cdp: { p50: 2, p95: 3 }, ms: { p50: 3, p95: 9 } });
  assert.throws(() => summarize([]));
});
