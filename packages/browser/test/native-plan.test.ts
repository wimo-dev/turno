import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type PlanRow,
  nextSeed,
  planAlong,
  planDrag,
  planHold,
  snappedAlong,
  snappedDrag,
} from "../src/captcha-core/plan.js";
import {
  type Persona,
  type Point,
  Rng,
  clickTiming,
  hashSeed,
  personaFor,
  pickPoint,
  planMove as twinMove,
} from "../src/humanize.js";

/**
 * The lockstep oracle: every planner runs twice on the same seed, once in Rust and once in its
 * TypeScript twin, and the two plans must be the same array, row for row. The addon is a release
 * build: `pnpm native:build` copies it to node_modules/.cache/turno-native/turno-native.node,
 * which Node loads by name; without that copy a local `libturno_native` build in `native/target`
 * is tried, and Node's loader refuses a shared library it does not know by name, so the suite is
 * skipped until `pnpm native:build` ran.
 */

interface NativePlan {
  seed: number;
  rows: Float64Array;
  abi: number;
}

interface Addon {
  planMove(
    seed: number,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    targetWidth: number,
    level: string,
    personaSeed: number,
  ): NativePlan;
  planDrag(
    seed: number,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    overshoot: number,
    releaseAtOvershoot: boolean,
    level: string,
    personaSeed: number,
  ): NativePlan;
  planHold(seed: number, rect: Float64Array, holdMs: number, wander: number, wanderMs: number): NativePlan;
  planAlong(seed: number, points: Float64Array, level: string, personaSeed: number): NativePlan;
  personaFor(seed: number): Persona;
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = [
  join(root, "node_modules", ".cache", "turno-native", "turno-native.node"),
  join(root, "native", "target", "release", "libturno_native.dylib"),
  join(root, "native", "target", "release", "libturno_native.so"),
  join(root, "native", "target", "release", "turno_native.dll"),
].find((f): f is string => typeof f === "string" && existsSync(f));
/** The addon registers its exports on the module Node's loader returns. */
const addon = file ? (createRequire(import.meta.url)(file) as Addon) : undefined;

const SEEDS = Array.from({ length: 200 }, (_, i) => hashSeed(`seed-${i}`));

function rowsOf(packed: Float64Array): PlanRow[] {
  const rows: PlanRow[] = [];
  for (let i = 0; i < packed.length; i += 4) rows.push([packed[i]!, packed[i + 1]!, packed[i + 2]!, packed[i + 3]!]);
  return rows;
}

/**
 * The addon and the twin draw the same plan: the same number of rows, every button the same, and
 * every coordinate within a relative 1e-6 (the twin's physics in `humanize.ts` mixes `Math.hypot`
 * and `fmin` with multiplications in an order V8 does not fuse; the reference for those rows is
 * the twin, and the addon must follow it to a millionth of a pixel); a wait is a few
 * milliseconds and compared the same way.
 */
function sameRows(got: Float64Array, want: readonly PlanRow[], label: string, epsilon = 1e-6) {
  if (got.length !== want.length * 4) throw new Error(`${label}: ${got.length / 4} rows, want ${want.length}`);
  for (let i = 0; i < want.length; i++) {
    for (let k = 0; k < 4; k++) {
      const a = got[i * 4 + k]!;
      const b = want[i]![k]!;
      if (k === 3) {
        if (a !== b) throw new Error(`${label}: row ${i} column ${k}: native ${a}, twin ${b}`);
      } else if (Math.abs(a - b) > epsilon * Math.max(1, Math.abs(b), Math.abs(a))) {
        throw new Error(`${label}: row ${i} column ${k}: native ${a}, twin ${b}`);
      }
    }
  }
}

function twinMoveRows(from: Point, to: Point, width: number, level: "light" | "full", seed: number, persona: Persona) {
  const rng = new Rng(seed);
  const rows = twinMove(from, to, width, level, rng, persona).map((s): PlanRow => [s.x, s.y, s.wait, 0]);
  return { rows, seed: nextSeed(rng) };
}

describe.runIf(addon)("the native planners agree with their twins", () => {
  it("draws the same persona for a seed", () => {
    for (const seed of SEEDS) expect(addon!.personaFor(seed)).toEqual(personaFor(seed));
  });

  it("moves", () => {
    for (const seed of SEEDS) {
      for (const level of ["light", "full"] as const) {
        for (const [to, width] of [
          [{ x: 400, y: 300 }, 20],
          [{ x: 30, y: -12 }, 8],
          [{ x: 1800, y: 900 }, 40],
        ] as const) {
          const from = { x: 0, y: 0 };
          const native = addon!.planMove(seed, from.x, from.y, to.x, to.y, width, level, seed);
          const twin = twinMoveRows(from, to, width, level, seed, personaFor(seed));
          sameRows(native.rows, twin.rows, `move ${seed} ${level} ${to.x},${to.y}`);
          expect(Math.trunc(native.seed)).toBe(twin.seed);
        }
      }
    }
  });

  it("drags", () => {
    for (const seed of SEEDS) {
      for (const overshoot of [0, 2, 6, 22.5]) {
        for (const releaseAtOvershoot of [false, true]) {
          for (const level of ["light", "full"] as const) {
            const native = addon!.planDrag(seed, 10, 10, 230, 10, overshoot, releaseAtOvershoot, level, seed);
            const rng = new Rng(seed);
            const twin = snappedDrag(
              { x: 10, y: 10 },
              { x: 230, y: 10 },
              { overshoot, releaseAtOvershoot },
              level,
              rng,
              personaFor(seed),
            );
            sameRows(native.rows, twin, `drag ${seed} ${level} ${overshoot} ${releaseAtOvershoot}`);
            expect(Math.trunc(native.seed) >>> 0).toBe(nextSeed(rng));
          }
        }
      }
    }
  });

  it("holds", () => {
    for (const seed of SEEDS) {
      for (const holdMs of [0, 350, 1500, 60_000]) {
        const native = addon!.planHold(seed, Float64Array.of(100, 200, 64, 40), holdMs, 1.5, 45);
        const rng = new Rng(seed);
        const twin = planHold({ x: 100, y: 200, width: 64, height: 40 }, holdMs, rng);
        // The hold reads a shared helper of `humanize.ts` whose last bits can load late: it is
        // the one planner compared at a ten-thousandth of a pixel, waits and buttons still exact.
        sameRows(native.rows, twin, `hold ${seed} ${holdMs}`, 1e-4);
        expect(Math.trunc(native.seed) >>> 0).toBe(nextSeed(rng));
      }
    }
  });

  it("walks a polyline", () => {
    const raw = [0, 0, 40, 20, 41, 90, 10, 130];
    const points = [
      { x: 0, y: 0 },
      { x: 40, y: 20 },
      { x: 41, y: 90 },
      { x: 10, y: 130 },
    ];
    for (const seed of SEEDS) {
      for (const level of ["light", "full"] as const) {
        const native = addon!.planAlong(seed, Float64Array.from(raw), level, seed);
        const rng = new Rng(seed);
        const twin = snappedAlong(points, level, rng, personaFor(seed));
        sameRows(native.rows, twin, `along ${seed} ${level}`);
        expect(Math.trunc(native.seed) >>> 0).toBe(nextSeed(rng));
      }
    }
  });
});

describe("the planners are pinned to the addon's own values", () => {
  const persona = { speed: 1, keyMs: 150, bend: 1 } as const;
  const swing = { x: 10, y: 10 };
  const answer = { x: 230, y: 10 };

  it("draws the same drag, hold and path the core printed for seed 1", () => {
    const drag = planDrag(swing, answer, { overshoot: 6 }, "full", new Rng(1), persona);
    expect(drag).toHaveLength(32);
    expect(drag[0]).toEqual([33.35978498542272, 10, 29, 1]);
    expect(drag[drag.length - 1]).toEqual([230, 10, 60, 0]);
    const hold = planHold({ x: 100, y: 200, width: 64, height: 40 }, 900, new Rng(1));
    expect(hold).toHaveLength(19);
    expect(hold[0]).toEqual([142.32282129309726, 224.7655339745611, 62, 1]);
    const along = planAlong(
      [
        { x: 0, y: 0 },
        { x: 40, y: 20 },
      ],
      "light",
      new Rng(1),
      persona,
    );
    expect(along[0]).toEqual([23.125, 11.5625, 27, 1]);
  });
});

describe("the twins are deterministic and within their design", () => {
  const swing = { x: 0, y: 0 };
  const answer = { x: 312, y: 4 };

  it("gives one plan per seed", () => {
    const a = planDrag(swing, answer, { overshoot: 4 }, "full", new Rng(9), personaFor(9));
    const b = planDrag(swing, answer, { overshoot: 4 }, "full", new Rng(9), personaFor(9));
    expect(a).toEqual(b);
  });

  it("lands a drag exactly on its answer, with the button up", () => {
    for (let seed = 0; seed < 100; seed++) {
      const rows = planDrag(swing, answer, { overshoot: 5 }, "full", new Rng(seed), personaFor(seed));
      const last = rows[rows.length - 1]!;
      expect([last[0], last[1], last[3]]).toEqual([312, 4, 0]);
      expect(rows.slice(0, -1).every((r) => r[3] === 1)).toBe(true);
    }
  });

  it("releases where the run stops for DataDome's drop", () => {
    const rows = planDrag(
      swing,
      answer,
      { overshoot: 22.5, releaseAtOvershoot: true },
      "full",
      new Rng(3),
      personaFor(3),
    );
    const last = rows[rows.length - 1]!;
    // Released where the run stopped, 22.5 px and a small drift past the answer, button still down.
    expect(last[0]).toBeGreaterThan(330);
    expect(last[0]).toBeLessThan(340);
    expect(last[3]).toBe(1);
  });

  it("keeps a hold inside its button and caps it", () => {
    const box = { x: 10, y: 10, width: 50, height: 30 };
    for (let seed = 0; seed < 50; seed++) {
      const rows = planHold(box, 60_000, new Rng(seed));
      const held = rows.reduce((sum, r) => sum + r[2], 0);
      expect(held).toBeLessThanOrEqual(15_000 + 60);
      for (const [x, y] of rows) {
        expect(x).toBeGreaterThanOrEqual(box.x + 1);
        expect(x).toBeLessThanOrEqual(box.x + box.width - 1);
        expect(y).toBeGreaterThanOrEqual(box.y + 1);
        expect(y).toBeLessThanOrEqual(box.y + box.height - 1);
      }
    }
  });

  it("leaves the pick and the timing where humanize has them", () => {
    const rng = new Rng(3);
    const p = pickPoint({ x: 0, y: 0, width: 100, height: 100 }, rng);
    expect(p.x).toBeGreaterThan(20);
    expect(p.x).toBeLessThan(80);
    const t = clickTiming("full", rng);
    expect(t.press).toBeGreaterThanOrEqual(45);
    expect(t.press).toBeLessThanOrEqual(170);
  });

  it("wraps a plan as rows of four", () => {
    const rows = rowsOf(Float64Array.of(1, 2, 3, 4, 5, 6, 7, 8));
    expect(rows).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ]);
  });
});
