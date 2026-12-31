import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { assignShards, costOf, timingKey, timingsFile } from "./helpers/shard-plan.js";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => JSON.parse(readFileSync(join(PKG, "test", file), "utf8")) as Record<string, number>;
const TIMINGS = read("shard-timings.json");
const MACOS = read("shard-timings-macos.json");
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
  it.each([
    ["Linux", TIMINGS],
    ["macOS", MACOS],
  ])("put every test file in exactly one part, for any number of parts, with the %s timings", (_, timings) => {
    expect(FILES.length).toBeGreaterThan(100);
    for (const count of [1, 2, 3, 4, 5, 6, 9]) {
      const parts = assignShards(FILES, timings, count);
      expect([...parts.keys()].sort()).toEqual([...new Set(FILES)].sort());
      for (const part of parts.values()) {
        expect(part).toBeGreaterThanOrEqual(0);
        expect(part).toBeLessThan(count);
      }
    }
  });

  it.each([
    ["Linux", TIMINGS],
    ["macOS", MACOS],
  ])(
    "take about as long with the %s timings: no part is over the even share by more than its longest file",
    (_, timings) => {
      const cost = costOf(timings);
      const longest = Math.max(...FILES.map(cost));
      for (const count of [2, 3, 4, 5, 6]) {
        const sums = loads(assignShards(FILES, timings, count), count, cost);
        const even = sums.reduce((a, b) => a + b, 0) / count;
        expect(Math.max(...sums)).toBeLessThanOrEqual(even + longest);
      }
    },
  );

  it("come out the same whatever order the files are listed in", () => {
    const parts = assignShards(FILES, TIMINGS, 6);
    expect(assignShards([...FILES].reverse(), TIMINGS, 6)).toEqual(parts);
  });

  it("count a file with no timing as the mean file, and leave none out", () => {
    const timings = { "test/a.test.ts": 100, "test/b.test.ts": 10, "test/c.test.ts": 1 };
    expect(costOf(timings)("test/new.test.ts")).toBe(37);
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

  it("split by the macOS timings on macOS and by the Linux ones elsewhere", () => {
    expect(timingsFile("darwin")).toBe("shard-timings-macos.json");
    expect(timingsFile("linux")).toBe("shard-timings.json");
    expect(timingsFile("win32")).toBe("shard-timings.json");
  });

  it("are cut by the sequencer from the timings of the platform it runs on", async () => {
    // Vitest's own modules load once, on the real platform: they pick native bindings by it.
    await import("vitest/node");
    /** The first of four parts, as the sequencer cuts it with `process.platform` set to `platform`. */
    const cut = async (platform: NodeJS.Platform): Promise<string[]> => {
      const real = Object.getOwnPropertyDescriptor(process, "platform");
      if (!real) throw new Error("process.platform has no descriptor");
      Object.defineProperty(process, "platform", { ...real, value: platform });
      try {
        vi.resetModules();
        const { DurationSequencer } = await import("./helpers/shard-sequencer.js");
        const ctx = { config: { shard: { index: 1, count: 4 }, root: PKG } };
        const specs = FILES.map((key) => ({ moduleId: join(PKG, key) }));
        const part = await new DurationSequencer(ctx as never).shard(specs as never);
        return part.map((spec) => timingKey(PKG, spec.moduleId)).sort();
      } finally {
        Object.defineProperty(process, "platform", real);
        vi.resetModules();
      }
    };
    const first = (timings: Record<string, number>) =>
      [...assignShards(FILES, timings, 4)]
        .filter(([, part]) => part === 0)
        .map(([key]) => key)
        .sort();
    // The two files cut the suite differently, so the part tells which one the sequencer read.
    expect(first(MACOS)).not.toEqual(first(TIMINGS));
    expect(await cut("darwin")).toEqual(first(MACOS));
    expect(await cut("linux")).toEqual(first(TIMINGS));
  });

  it("time only test files that exist, in both timings files", () => {
    for (const timings of [TIMINGS, MACOS]) {
      expect(Object.keys(timings).filter((key) => !FILES.includes(key))).toEqual([]);
      expect(Object.keys(timings)).toEqual(Object.keys(timings).sort());
    }
  });

  it("key a file by its path from the package, with forward slashes", () => {
    expect(timingKey(PKG, join(PKG, "test", "sub", "x.test.ts"))).toBe("test/sub/x.test.ts");
  });
});
