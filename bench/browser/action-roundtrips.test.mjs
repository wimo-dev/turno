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

test("paired deltas use matching pairs and a reproducible interval", async () => {
  const { pairedSummary } = await import("./lib/action-roundtrips.mjs");
  const pairs = Array.from({ length: 20 }, (_, i) => ({ off: { ms: i, cdp: 20 }, on: { ms: i - 2, cdp: 15 } }));
  const result = pairedSummary(pairs);
  assert.deepEqual(result.ms.delta, { p50: -2, p95: -2 });
  assert.deepEqual(result.ms.ci95, { p50: [-2, -2], p95: [-2, -2] });
  assert.deepEqual(result.cdp.delta, { p50: -5, p95: -5 });
  assert.throws(() => pairedSummary(pairs.slice(0, 4)));
});
