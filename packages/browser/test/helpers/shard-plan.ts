/** How the browser suite splits into parts (shard-sequencer.ts), apart from Vitest so a test can import it. */
import { relative, sep } from "node:path";

export type Timings = Readonly<Record<string, number>>;

/** The timings the parts are split by on this platform, a file next to the tests. */
export function timingsFile(platform: NodeJS.Platform): string {
  return platform === "darwin" ? "shard-timings-macos.json" : "shard-timings.json";
}

/** A file's key in shard-timings.json: its path from the package root, with forward slashes. */
export function timingKey(root: string, file: string): string {
  return relative(root, file).split(sep).join("/");
}

/**
 * Seconds a file is expected to take: its timing, or for a file with none (a new one) the mean of
 * all timings. Most files take a second or two and a few take minutes, so the mean, not the median,
 * keeps a new Chrome test from counting as a trivial one.
 */
export function costOf(timings: Timings): (key: string) => number {
  const known = Object.values(timings);
  const mean = known.length ? Math.round(known.reduce((a, b) => a + b, 0) / known.length) : 1;
  return (key) => (Object.hasOwn(timings, key) ? (timings[key] ?? mean) : mean);
}

/** Longest first; equal costs by key, so every runner computes the same order. */
export function longestFirst(cost: (key: string) => number): (a: string, b: string) => number {
  return (a, b) => cost(b) - cost(a) || (a < b ? -1 : a > b ? 1 : 0);
}

/** The part, from 0 to `count - 1`, of each key: longest first, each to the part with the least time. */
export function assignShards(keys: readonly string[], timings: Timings, count: number): Map<string, number> {
  const cost = costOf(timings);
  const loads = new Array<number>(count).fill(0);
  const parts = new Map<string, number>();
  for (const key of [...new Set(keys)].sort(longestFirst(cost))) {
    let part = 0;
    for (let i = 1; i < count; i++) if ((loads[i] ?? 0) < (loads[part] ?? 0)) part = i;
    loads[part] = (loads[part] ?? 0) + cost(key);
    parts.set(key, part);
  }
  return parts;
}
