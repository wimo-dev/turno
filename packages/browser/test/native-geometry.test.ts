import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KINDS } from "../src/captcha-core/detect.js";
import {
  ANCHORS,
  type Rect,
  type WindowFit,
  anchorPoint,
  fitTransform,
  isBadge,
  sizeGate,
  toScreen,
} from "../src/captcha-core/geometry.js";

/**
 * The anchor table, the two gates and the screen transform, the addon against the twin, on a
 * small deterministic grid: every kind, boxes that pass and fail the gates, zoom 50% to 300%,
 * pinch zoom, a window border, docked chrome, and two-point fits.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
interface Addon {
  sizeGate(kind: number, rect: Float64Array): boolean;
  isBadge(rect: Float64Array, vx: number, vy: number): boolean;
  anchorPoint(kind: number, rect: Float64Array): Float64Array | null;
  toScreen(fit: Float64Array, points: Float64Array): Float64Array;
  fitTransform(fit: Float64Array, observations: Float64Array): Float64Array | null;
}
const addon = existsSync(file) ? (createRequire(import.meta.url)(file) as Addon) : undefined;

function fitNumbers(f: WindowFit): Float64Array {
  return Float64Array.of(
    f.window[0],
    f.window[1],
    f.window[2],
    f.window[3],
    f.inner[0],
    f.inner[1],
    f.visualOffset[0],
    f.visualOffset[1],
    f.visualScale,
    f.zoom,
    f.devicePixelRatio,
    f.osScale,
    f.bottomChrome,
  );
}

const fits: WindowFit[] = [
  {
    window: [0, 0, 1280, 800],
    inner: [1280, 800],
    visualOffset: [0, 0],
    visualScale: 1,
    zoom: 1,
    devicePixelRatio: 1,
    osScale: 1,
    bottomChrome: 0,
  },
  {
    window: [100, 50, 1000, 800],
    inner: [1000, 700],
    visualOffset: [0, 0],
    visualScale: 1,
    zoom: 1,
    devicePixelRatio: 2,
    osScale: 2,
    bottomChrome: 0,
  },
  {
    window: [40, 20, 1512, 950],
    inner: [1512, 800],
    visualOffset: [0, 0],
    visualScale: 1,
    zoom: 1.25,
    devicePixelRatio: 2,
    osScale: 2,
    bottomChrome: 150,
  },
  {
    window: [-800, 0, 800, 600],
    inner: [800, 600],
    visualOffset: [60, 40],
    visualScale: 2.5,
    zoom: 0.67,
    devicePixelRatio: 2,
    osScale: 1.5,
    bottomChrome: 37,
  },
  {
    window: [0, 0, 1920, 1080],
    inner: [960, 540],
    visualOffset: [12.5, 7.25],
    visualScale: 0.5,
    zoom: 3,
    devicePixelRatio: 3,
    osScale: 1,
    bottomChrome: 0,
  },
];

const rects: Rect[] = [
  [0, 0, 300, 65],
  [12.5, 33.25, 149.99, 40],
  [100, 200, 0, 0],
  [1100, 700, 70, 60],
  [1040.5, 641, 1, 1],
  [-5, -10, 400, 120],
];

const points = [
  [0, 0],
  [1, 1],
  [100, 100],
  [640, 400],
  [1919.5, 1079.75],
];

describe.runIf(addon)("the native geometry agrees with its twin", () => {
  it("gates boxes the same way", () => {
    for (const kind of KINDS) {
      for (const rect of rects)
        expect(addon!.sizeGate(KINDS.indexOf(kind), Float64Array.from(rect))).toBe(sizeGate(kind, rect));
    }
  });

  it("refuses the badge the same way", () => {
    for (const rect of rects) {
      for (const viewport of [
        [1280, 800],
        [1920, 1080],
        [1104, 770],
      ] as const) {
        expect(addon!.isBadge(Float64Array.from(rect), viewport[0], viewport[1])).toBe(
          isBadge(rect, [viewport[0], viewport[1]]),
        );
      }
    }
  });

  it("puts the click point where the table says", () => {
    for (const kind of KINDS) {
      for (const rect of rects) {
        const native = addon!.anchorPoint(KINDS.indexOf(kind), Float64Array.from(rect));
        const twin = anchorPoint(kind, rect);
        expect(native === null ? undefined : Array.from(native)).toEqual(twin);
      }
    }
  });

  it("maps viewport points to the screen", () => {
    for (const fit of fits) {
      const native = addon!.toScreen(fitNumbers(fit), Float64Array.from(points.flat()));
      const twin = points.flatMap(([x, y]) => toScreen(fit, [x!, y!]));
      expect(Array.from(native)).toEqual(twin);
    }
  });

  it("fits the offset from observations", () => {
    for (const fit of fits) {
      const rows: number[] = [];
      for (const [x, y] of points) {
        const [sx, sy] = toScreen(fit, [x!, y!]);
        rows.push(x!, y!, sx + 2.5, sy - 1.25);
      }
      const native = addon!.fitTransform(fitNumbers(fit), Float64Array.from(rows));
      const twin = fitTransform(rows, fit);
      expect(native === null ? undefined : Array.from(native)).toEqual(twin);
      expect(twin).toEqual([2.5, -1.25]);
    }
    const fit = fits[0]!;
    expect(addon!.fitTransform(fitNumbers(fit), Float64Array.of())).toBeNull();
    expect(fitTransform([1, 2, 3], fit)).toBeUndefined();
  });
});

describe("the geometry table", () => {
  it("holds every kind the scan knows, in the same order", () => {
    expect(ANCHORS.map((a) => a.kind)).toEqual([...KINDS]);
  });
});
