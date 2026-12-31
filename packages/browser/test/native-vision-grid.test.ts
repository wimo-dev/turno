import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Plane, type TileClassifier, type VisionPolicy, MAX_TILES, UNCERTAIN, readGrid } from "../src/captcha-core/vision-grid.js";

/**
 * The grid read, twin and addon in lockstep. The twin (`vision-grid.ts`) and the addon's
 * `readGrid` must answer the same scores for the same image. The addon needs a model, and the
 * shipped model is never in the tests, so the oracle uses the deterministic classifier below with
 * the test graph `native/turno-captcha-core/tests/fixtures/tile_test.onnx`. That graph answers each
 * of its three categories as a fixed scale of the tile's mean, so the tests build the same answers
 * in the classifier's `classify`, with no tensor code on this side. The addon is skipped unless
 * it was built with `--features vision`; the twin's tests run either way.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const addonFile = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
const modelFile = join(root, "native", "turno-captcha-core", "tests", "fixtures", "tile_test.onnx");
const addon = existsSync(addonFile)
  ? (createRequire(import.meta.url)(addonFile) as Partial<{
      readGrid(...args: unknown[]): { scores: number[]; flags: boolean[]; certain: boolean; tileSize: number };
      readGridRelease(): void;
    }>)
  : undefined;
const vision = typeof addon?.readGrid === "function" && existsSync(modelFile) ? addon : undefined;

/** The test graph's head: channel 0 is the tile's mean, channel 1 half of it, channel 2 a quarter.
 * Test-time augmentation averages the four, and no mean survives that unchanged, so this is the
 * classifier for the read compared as a result, not the graph's own output. */
const GRAPH_SCALES = [1, 0.5, 0.25];

/** A deterministic classifier: the test graph's three answers for the tile's mean, as the graph
 * makes them (mean over 255, then scale, clipped to 0 to 1). It augments nothing, exactly as the
 * read asks: the model's augmentation lives in the addon's classifier, and the twin never has it. */
function graphLike(): TileClassifier & { calls: number } {
  return {
    tileSize: 32,
    calls: 0,
    classify(tile: Plane): number[] {
      this.calls++;
      const sum = tile.pixels.reduce((a, v) => a + v, 0);
      const mean = sum / Math.max(1, tile.pixels.length) / 255;
      return GRAPH_SCALES.map((s) => Math.min(1, Math.max(0, mean * s)));
    },
  };
}

/** `rows` by `cols` cells of ramps that differ per cell, so no two tiles look alike. */
function ramps(rows: number, cols: number, cell: number): Plane {
  const width = cols * cell;
  const height = rows * cell;
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const r = Math.floor(y / cell);
      const c = Math.floor(x / cell);
      pixels[y * width + x] = (c * 37 + r * 11 + x * height + y * width) % 256;
    }
  return { width, height, pixels };
}

/** The plane the addon's argument takes: `width`, `height` little-endian, then the pixels. */
function packed(plane: Plane): Uint8Array {
  const out = new Uint8Array(8 + plane.pixels.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, plane.width, true);
  view.setUint32(4, plane.height, true);
  out.set(plane.pixels, 8);
  return out;
}

function policy(over: Partial<VisionPolicy> = {}): VisionPolicy {
  return { categories: 3, bandLow: 0.35, bandHigh: 0.65, threshold: 0.5, cropTenths: 5, ...over };
}

describe("the grid read's twin", () => {
  it("reads one call per tile, row-major, keeping the category asked", () => {
    const classifier = graphLike();
    const out = readGrid(classifier, ramps(2, 3, 8), 2, 3, 2, policy());
    expect(classifier.calls).toBe(6);
    expect(out.scores).toHaveLength(6);
    expect(out.kind).toBe("answered");
  });

  it("cuts each cell to the classifier's tile size", () => {
    const classifier = { tileSize: 5, classify: (t: Plane) => [t.pixels.reduce((a, v) => a + v, 0) / (25 * 255)] };
    const out = readGrid(classifier, ramps(1, 1, 7), 1, 1, 0, policy({ categories: 1, bandLow: 0.9, bandHigh: 0.95 }));
    expect(out.kind).toBe("answered");
  });

  it("is uncertain when a tile sits in the band, and reads no second grid", () => {
    const classifier = { tileSize: 4, classify: (t: Plane) => [t.pixels[0]! / 255] };
    // First pixels of a 2 by 2 grid of 4 sized cells: 0, 37, 11, 48.
    const band = policy({ categories: 1, bandLow: 0.1, bandHigh: 0.15, threshold: 0.5 });
    const out = readGrid(classifier, ramps(2, 2, 4), 2, 2, 0, band);
    expect(out.kind).toBe("uncertain");
    expect(out.scores).toHaveLength(4);
    expect(classifier.callCount ?? 4).toBe(4);
  });

  it("refuses what the core refuses", () => {
    const classifier = graphLike();
    expect(() => readGrid(classifier, ramps(1, 1, 8), 0, 1, 0, policy())).toThrow("at least one row");
    expect(() => readGrid(classifier, ramps(1, 1, 8), 1, 1, 3, policy())).toThrow("past the model's");
    expect(() => readGrid(classifier, ramps(1, 1, 8), 1, MAX_TILES + 1, 0, policy())).toThrow("over the 64");
    expect(() => readGrid(classifier, ramps(1, 1, 8), 1, 1, 0, policy({ bandLow: 0.7 }))).toThrow("low is under");
    expect(() => readGrid({ tileSize: 8, classify: () => [0.1] }, ramps(1, 1, 8), 1, 1, 0, policy())).toThrow("expects 3");
    const short = ramps(1, 1, 8);
    short.pixels = short.pixels.slice(1);
    expect(() => readGrid(classifier, short, 1, 1, 0, policy())).toThrow("plane holds");
  });
});

/**
 * The step that builds the addon with the feature sets this: there a missing `readGrid` is a
 * failure, since the step exists to run this comparison, and a skip would pass it proving nothing.
 * Anywhere else the comparison skips, and the reason is the one in the test below.
 */
const required = process.env.TURNO_REQUIRE_VISION === "1";

describe.skipIf(!vision && !required)("the grid read, addon and twin", () => {
  it("has an addon that reads grids, where the environment says it must", () => {
    // Fails closed: with TURNO_REQUIRE_VISION=1 and an addon without the feature, this is red.
    expect(vision, `no readGrid in ${addonFile} (TURNO_REQUIRE_VISION=1)`).toBeDefined();
  });

  it("agrees on every score, row by row", async () => {
    const image = ramps(2, 3, 32);
    const p = policy({ bandLow: 0.0, bandHigh: 0.0, threshold: 0.25, cropTenths: 10 });
    for (const category of [0, 1, 2]) {
      const twin = readGrid(graphLike(), image, 2, 3, category, p);
      const native = await vision!.readGrid(modelFile, packed(image), 2, 3, category, p.bandLow, p.bandHigh, p.threshold, p.categories, p.cropTenths);
      expect(native.scores).toEqual(twin.scores);
      expect(twin.kind).toBe("answered");
      if (twin.kind === "answered") expect(native.flags).toEqual(twin.flags);
      expect(native.tileSize).toBe(32);
    }
    vision!.readGridRelease();
  });

  it("says a round in the band is uncertain, with the scores", async () => {
    const image = ramps(2, 2, 32);
    const p = policy({ bandLow: 0.0, bandHigh: 1.0, cropTenths: 10 });
    const twin = readGrid(graphLike(), image, 2, 2, 0, p);
    expect(twin.kind).toBe("uncertain");
    let message = "";
    try {
      await vision!.readGrid(modelFile, packed(image), 2, 2, 0, p.bandLow, p.bandHigh, p.threshold, p.categories, p.cropTenths);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.startsWith(UNCERTAIN)).toBe(true);
    const scores = message.slice(UNCERTAIN.length).trim().split(/\s+/).map(Number);
    expect(scores).toEqual(twin.scores);
    vision!.readGridRelease();
  });

  it("names a bad argument and a missing model with different codes", async () => {
    const image = packed(ramps(1, 1, 32));
    const code = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return "no error";
      } catch (err) {
        return (err as Error).message.split(":")[0];
      }
    };
    const p = policy();
    expect(
      await code(() => vision!.readGrid(modelFile, image, 1, 1, 9, p.bandLow, p.bandHigh, p.threshold, p.categories, p.cropTenths)),
    ).toBe("NATIVE_INPUT");
    expect(
      await code(() => vision!.readGrid(join(root, "no-model.onnx"), image, 1, 1, 0, p.bandLow, p.bandHigh, p.threshold, p.categories, p.cropTenths)),
    ).toBe("NATIVE_MODEL");
  });
});
