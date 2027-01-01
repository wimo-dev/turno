#!/usr/bin/env node
// The captcha planners: how long one plan takes in the native addon and in its TypeScript twin,
// crossing included, over the two hundred seeds of the oracle.
//
//   pnpm build && pnpm native:build && node bench/native/planners.mjs
//
// Reports the median and p99 per planner. Whether the two draw the same plan is not checked here:
// the oracle (test/native-plan.test.ts) does that, in the test runner it is designed for.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = join(root, "packages", "browser", "dist");
const humanize = await import(pathToFileURL(join(dist, "humanize.js")).href);
const plan = await import(pathToFileURL(join(dist, "captcha-core", "plan.js")).href);
const addon = createRequire(import.meta.url)(join(root, "node_modules", ".cache", "turno-native", "turno-native.node"));

const SEEDS = Array.from({ length: 200 }, (_, i) => humanize.hashSeed(`seed-${i}`));

const planners = [
  [
    "move",
    (s) => addon.planMove(s, 0, 0, 400, 300, 20, "full", s),
    (s) =>
      humanize.planMove({ x: 0, y: 0 }, { x: 400, y: 300 }, 20, "full", new humanize.Rng(s), humanize.personaFor(s)),
  ],
  [
    "drag",
    (s) => addon.planDrag(s, 10, 10, 230, 10, 22.5, false, "full", s),
    (s) =>
      plan.planDrag(
        { x: 10, y: 10 },
        { x: 230, y: 10 },
        { overshoot: 22.5 },
        "full",
        new humanize.Rng(s),
        humanize.personaFor(s),
      ),
  ],
  [
    "hold",
    (s) => addon.planHold(s, Float64Array.of(100, 200, 64, 40), 900, 1.5, 45),
    (s) => plan.planHold({ x: 100, y: 200, width: 64, height: 40 }, 900, new humanize.Rng(s)),
  ],
  [
    "along",
    (s) => addon.planAlong(s, Float64Array.of(0, 0, 40, 20, 41, 90, 10, 130), "light", s),
    (s) =>
      plan.planAlong(
        [
          { x: 0, y: 0 },
          { x: 40, y: 20 },
          { x: 41, y: 90 },
          { x: 10, y: 130 },
        ],
        "light",
        new humanize.Rng(s),
        humanize.personaFor(s),
      ),
  ],
];

/** Median and p99 of one call, in ns: a warm-up, then two hundred batches of a hundred. */
function time(fn) {
  for (let i = 0; i < 2_000; i++) fn(SEEDS[i % SEEDS.length]);
  const samples = [];
  for (let round = 0; round < 200; round++) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < 100; i++) fn(SEEDS[i % SEEDS.length]);
    samples.push(Number(process.hrtime.bigint() - start) / 100);
  }
  samples.sort((a, b) => a - b);
  return `${samples[samples.length >> 1].toFixed(0)} ns (p99 ${samples[Math.floor(samples.length * 0.99)].toFixed(0)})`;
}

/** The rows a call returns (the addon packs them in one array, the twins return a list). */
const rows = (call, seed) => {
  const result = call(seed);
  return result.rows ? result.rows.length / 4 : result.length;
};

for (const [name, native, twin] of planners) {
  const nativeTime = time(native);
  const twinTime = time(twin);
  const seed = SEEDS[0];
  console.log(
    `${name.padEnd(6)} native ${nativeTime.padEnd(22)} twin ${twinTime.padEnd(22)} rows ${rows(native, seed)}/${rows(twin, seed)}`,
  );
}
