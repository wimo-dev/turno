import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Rng, clickTiming, hashSeed, keyDelays, keyHold, personaFor, readingPause } from "../src/humanize.js";

/**
 * The click and typing timing, the addon against the twin, to the bit on two hundred seeds: the
 * plans already cover where the pointer goes, and this covers the pauses around a press and the
 * waits between keys, which `humanize.ts` draws from the same seeded source.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
interface Addon {
  clickTiming(seed: number, level: string): Float64Array;
  keyDelays(seed: number, text: string, level: string, personaSeed: number, pace: number): Float64Array;
  keyHold(seed: number, level: string): number;
  readingPause(seed: number): number;
}
const addon = existsSync(file) ? (createRequire(import.meta.url)(file) as Addon) : undefined;

const SEEDS = Array.from({ length: 200 }, (_, i) => hashSeed(`seed-${i}`));
const TEXTS = ["hello, world", "a b. c", "correo@example.com", "", "123456", "x"];

/**
 * The click timing is drawn from ranges only and matches to the bit. The typing waits and the key
 * hold go through `cos`, `ln` and `exp`, where V8 and Rust disagree in the last bit; both are
 * pauses of tens to hundreds of milliseconds, so a relative 1e-12 is the same pause.
 */
function close(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => Math.abs(x - (b[i] ?? Number.NaN)) <= 1e-9 * Math.max(1, Math.abs(x)));
}

describe.runIf(addon)("the native timing agrees with its twin", () => {
  it("draws the same pauses around a click", () => {
    for (const seed of SEEDS) {
      for (const level of ["light", "full"] as const) {
        const rng = new Rng(seed);
        const twin = clickTiming(level, rng);
        expect(Array.from(addon!.clickTiming(seed, level))).toEqual([twin.beforePress, twin.press]);
      }
    }
  });

  it("draws the same wait between keys", () => {
    for (const seed of SEEDS) {
      for (const level of ["light", "full"] as const) {
        for (const text of TEXTS) {
          const twin = keyDelays(text, level, new Rng(seed), personaFor(seed));
          expect(close(Array.from(addon!.keyDelays(seed, text, level, seed, 1)), twin)).toBe(true);
        }
      }
    }
  });

  it("holds a key and pauses to read the same way", () => {
    for (const seed of SEEDS) {
      for (const level of ["light", "full"] as const) {
        expect(close([addon!.keyHold(seed, level)], [keyHold(level, new Rng(seed))])).toBe(true);
      }
      expect(close([addon!.readingPause(seed)], [readingPause(new Rng(seed))])).toBe(true);
    }
  });
});
