import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assignShards, costOf, timingKey } from "./helpers/shard-plan.js";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const TIMINGS = JSON.parse(readFileSync(join(PKG, "test", "shard-timings.json"), "utf8")) as Record<string, number>;
const FILES = readdirSync(join(PKG, "test"), { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".test.ts"))
  .map((file) => timingKey(PKG, join(PKG, "test", file)));

/** The seconds of each part, from 0 to `count - 1`. */
function loads(parts: Map<string, number>, count: number, cost: (key: string) => number): number[] {
  const sums = new Array<number>(count).fill(0);
  for (const [key, part] of parts) sums[part] = (sums[part] ?? 0) + cost(key);
  return sums;
}

describe("the browser suite's parts", () => {
  it("put every test file in exactly one part, for any number of parts", () => {
    expect(FILES.length).toBeGreaterThan(100);
    for (const count of [1, 2, 3, 5, 6, 9]) {
      const parts = assignShards(FILES, TIMINGS, count);
      expect([...parts.keys()].sort()).toEqual([...new Set(FILES)].sort());
      for (const part of parts.values()) {
        expect(part).toBeGreaterThanOrEqual(0);
        expect(part).toBeLessThan(count);
      }
    }
  });

  it("take about as long: no part is over the even share by more than its longest file", () => {
    const cost = costOf(TIMINGS);
    const longest = Math.max(...FILES.map(cost));
    for (const count of [2, 3, 5, 6]) {
      const sums = loads(assignShards(FILES, TIMINGS, count), count, cost);
      const even = sums.reduce((a, b) => a + b, 0) / count;
      expect(Math.max(...sums)).toBeLessThanOrEqual(even + longest);
    }
  });

  it("come out the same whatever order the files are listed in", () => {
    const parts = assignShards(FILES, TIMINGS, 6);
    expect(assignShards([...FILES].reverse(), TIMINGS, 6)).toEqual(parts);
  });

  it("count a file with no timing as the median file, and leave none out", () => {
    const timings = { "test/a.test.ts": 100, "test/b.test.ts": 10, "test/c.test.ts": 1 };
    expect(costOf(timings)("test/new.test.ts")).toBe(10);
    expect(costOf({})("test/new.test.ts")).toBe(1);
    const parts = assignShards(["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/new.test.ts"], timings, 2);
    expect(parts.get("test/a.test.ts")).toBe(0);
    expect([parts.get("test/b.test.ts"), parts.get("test/new.test.ts"), parts.get("test/c.test.ts")]).toEqual([
      1, 1, 1,
    ]);
  });

  it("leave a part empty when there are more parts than files", () => {
    const parts = assignShards(["test/a.test.ts"], {}, 3);
    expect([...parts.values()]).toEqual([0]);
  });

  it("key a file by its path from the package, with forward slashes", () => {
    expect(timingKey(PKG, join(PKG, "test", "sub", "x.test.ts"))).toBe("test/sub/x.test.ts");
  });
});
