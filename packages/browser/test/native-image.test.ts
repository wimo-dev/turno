import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { type Gray, bestX, imageKind, planeOf, scoreAt, slideDistance } from "../src/captcha-core/image.js";
import { decodeGray, outlineAnswer, slideAnswer } from "../src/native-core.js";

/**
 * The image work's first step: what a puzzle's body is, where a piece sits in a background, and
 * the drag that distance asks for. The score and the find are the twin's; the answer goes through
 * the addon when it loaded, and the two must agree to the bit.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
const addon = existsSync(file)
  ? (createRequire(import.meta.url)(file) as {
      slideAnswer(a: number, b: number, c: number): number | null;
      decodeGray(body: Uint8Array): Uint8Array | null;
      outlineAnswer(bg: Uint8Array, piece: Uint8Array, pieceTop: number, left: number): number | null;
    })
  : undefined;

function plane(width: number, height: number, f: (x: number, y: number) => number): Gray {
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels[y * width + x] = f(x, y) & 0xff;
  return { width, height, pixels };
}

describe("what a puzzle's body is", () => {
  it("names the three formats the widgets send", () => {
    expect(imageKind(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))).toBe("png");
    expect(imageKind(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(imageKind(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("webp");
    expect(imageKind(Uint8Array.from([0x47, 0x49, 0x46]))).toBeUndefined();
  });

  it("finds the piece where the background holds it", () => {
    const bg = plane(120, 60, (x, y) => (x < 60 ? x * 3 + y : (x * 7 + y * 13) % 251));
    const piece = plane(20, 20, (x, y) => ((x + 70) * 7 + (y + 20) * 13) % 251);
    const found = bestX(bg, piece, 20, 0, 100);
    expect(found?.x).toBe(70);
    expect(found?.score).toBeGreaterThan(0.99);
  });

  it("skips a candidate that runs off the plane", () => {
    const bg = plane(28, 30, (x, y) => (((x * 13) ^ (y * 7)) % 5) * 51);
    const piece = plane(20, 20, (x, y) => (((x * 13) ^ (y * 7)) % 5) * 51);
    expect(scoreAt(bg, piece, 0, 9)).toBeNaN();
    expect(bestX(bg, piece, 0, 9, 20)).toBeUndefined();
  });

  it("counts a flat piece as no evidence", () => {
    const bg = plane(30, 30, (x, y) => (x + y) % 256);
    const flat = plane(10, 10, () => 7);
    expect(scoreAt(bg, flat, 0, 0)).toBe(0);
  });
});

describe("the drag a slider asks for", () => {
  it("is the distance between the two x, in CSS px", () => {
    expect(slideDistance(172, 40, 1)).toBe(132);
    expect(slideDistance(172, 40, 0.5)).toBe(66);
    expect(slideDistance(40, 40, 1)).toBeUndefined();
    expect(slideDistance(30, 40, 1)).toBeUndefined();
    expect(slideDistance(50, 1, 0)).toBeUndefined();
  });

  it.runIf(addon)("agrees with the addon to the bit", () => {
    for (const [best, start, scale] of [
      [172, 40, 1],
      [172, 40, 0.5],
      [1234, 1, 0.3333333333333333],
      [90, 90, 1],
      [10, 90, 1],
      [90, 10, 1.75],
    ] as const) {
      const twin = slideDistance(best, start, scale);
      const native = addon!.slideAnswer(best, start, scale);
      expect(native).toEqual(twin ?? null);
      expect(slideAnswer(best, start, scale)).toEqual(twin);
    }
  });
});

/** The smallest PNG the decoder should read: two columns, black and white, a 2 by 1 RGB image. */
function tinyPng(): Uint8Array {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: number[]) => {
    let c = 0xffffffff;
    for (const x of bytes) c = (table[(c ^ x) & 255]! ^ (c >>> 8)) >>> 0;
    return (c ^ 0xffffffff) >>> 0;
  };
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const chunk = (type: string, data: number[]) => {
    const body = [...new TextEncoder().encode(type), ...data];
    return [...u32(data.length), ...body, ...u32(crc(body))];
  };
  // The scanline filter byte and the two pixels, deflated as a PNG expects.
  const compressed = deflateSync(Buffer.from([0, 0, 0, 0, 255, 255, 255]));
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(2), ...u32(1), 8, 2, 0, 0, 0]),
    ...chunk("IDAT", [...compressed]),
    ...chunk("IEND", []),
  ]);
}

describe("decoding a puzzle's image", () => {
  it.runIf(addon)("reads a PNG to its luma plane, black left and white right", () => {
    const packed = addon!.decodeGray(tinyPng());
    expect(packed).not.toBeNull();
    const gray = planeOf(packed!);
    expect([gray.width, gray.height]).toEqual([2, 1]);
    expect(gray.pixels[0]).toBeLessThan(16);
    expect(gray.pixels[1]).toBeGreaterThan(239);
  });

  it.runIf(addon)("has no plane for a body that is not an image", () => {
    expect(addon!.decodeGray(Uint8Array.from([0x47, 0x49, 0x46]))).toBeNull();
    expect(decodeGray(Uint8Array.from([0x47, 0x49, 0x46]))).toBeUndefined();
  });
});

describe("the outline scan", () => {
  it.runIf(addon)("finds the x a cut-out piece was taken from, through the addon", () => {
    const png = (width: number, height: number, f: (x: number, y: number) => [number, number, number]) => {
      const raw = Buffer.alloc((width * 3 + 1) * height);
      for (let y = 0; y < height; y++) {
        raw[y * (width * 3 + 1)] = 0;
        for (let x = 0; x < width; x++) {
          const [r, g, b] = f(x, y);
          raw.set([r, g, b], y * (width * 3 + 1) + 1 + x * 3);
        }
      }
      const table = Array.from({ length: 256 }, (_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        return c >>> 0;
      });
      const crc = (bytes: number[]) => {
        let c = 0xffffffff;
        for (const x of bytes) c = (table[(c ^ x) & 255]! ^ (c >>> 8)) >>> 0;
        return (c ^ 0xffffffff) >>> 0;
      };
      const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
      const chunk = (type: string, data: number[]) => {
        const body = [...new TextEncoder().encode(type), ...data];
        return [...u32(data.length), ...body, ...u32(crc(body))];
      };
      return Uint8Array.from([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...chunk("IHDR", [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
        ...chunk("IDAT", [...deflateSync(raw)]),
        ...chunk("IEND", []),
      ]);
    };
    // A background with a stripe of the piece's colors at 40 to 43 and near black everywhere the
    // scan looks else, and the piece cut from the stripe: the scan sees one run, at 40, clear of
    // `left`, and answers with its middle.
    const stripe = (x: number, y: number): [number, number, number] => [200 + (y % 40), 120 + (x % 40), 60 + (y % 40)];
    const bg = png(100, 20, (x, y) => (x >= 40 && x < 44 ? stripe(x - 40, y) : [8, 8, 8]));
    const piece = png(16, 16, (_x, y) => stripe(0, y + 2));
    // The run is columns 40 to 43; the answer is its middle. A `left` past it has no run.
    expect(addon!.outlineAnswer(bg, piece, 2, 0)).toBe(48);
    expect(addon!.outlineAnswer(bg, piece, 2, 30)).toBe(48);
    expect(addon!.outlineAnswer(bg, piece, 2, 44)).toBeNull();
    expect(outlineAnswer(bg, piece, 2, 0)).toBe(48);
    expect(outlineAnswer(bg, piece, 2, 44)).toBeUndefined();
  });
});
