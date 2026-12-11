import { describe, expect, it } from "vitest";
import { shortRandomSegment } from "../src/storage-mask.js";
import { UrlMask } from "../src/url-mask.js";

/**
 * A random path segment of 16 to 23 characters reads a mark even when some of its characters
 * repeat (`shortRandomSegment`), while a slug, a timestamp or a number stays readable. The sweep is
 * seeded, so a failure names a token that fails again.
 */

/** A small seeded generator. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SEED = 20261211;
const LENGTHS = [16, 17, 18, 19, 20, 21, 22, 23, 24, 32, 64];
/** Tokens per alphabet and length: 1,000,000 with `TURNO_SLOW_TESTS=1` (about 9 minutes), else 5,000. */
const PER_ROW = process.env.TURNO_SLOW_TESTS === "1" ? 1_000_000 : 5_000;

describe("short random path segments", () => {
  it(
    `masks every random base62 and base64url token of ${LENGTHS.join(", ")} characters in a path (seed ${SEED})`,
    () => {
      const next = random(SEED);
      const rows: string[] = [];
      const shown: string[] = [];
      for (const [name, alphabet] of [
        ["base62", BASE62],
        ["base64url", `${BASE62}-_`],
      ] as const)
        for (const length of LENGTHS) {
          const mask = new UrlMask(() => {});
          let row = 0;
          for (let i = 0; i < PER_ROW; i++) {
            let t = "";
            for (let k = 0; k < length; k++) t += alphabet[Math.floor(next() * alphabet.length)];
            if (mask.text(`https://app.example.com/area/${t}/view`).includes(t)) {
              row++;
              shown.push(t);
            }
          }
          rows.push(`${name} ${length}: ${row} of ${PER_ROW}`);
        }
      console.info(`short path segments, seed ${SEED}:\n${rows.join("\n")}`);
      expect(shown).toEqual([]);
    },
    PER_ROW > 5_000 ? 1_800_000 : 30_000,
  );

  it("masks a short token whose characters repeat, and letters of one case that do not read as words", () => {
    const mask = new UrlMask(() => {});
    for (const segment of ["x7Rx7Rx7Rb2Qb2Qb", "qzkvbtrmwplxhfjd", "QZKVBTRMWPLXHFJD", "kx-qmzb_wfplrtah"]) {
      expect(mask.text(`https://app.example.com/area/${segment}/view`), segment).toMatch(
        /\/area\/\[masked:[\w-]+\]\/view$/,
      );
    }
  });

  it("keeps a slug, a timestamp and a number readable", () => {
    const mask = new UrlMask(() => {});
    for (const segment of [
      "getting-started-guide",
      "annual_report_summary",
      "ANNUAL_REPORT_DRAFT",
      "how-to-reset-a-router",
      "20261211T103000Z",
      "2026-12-11T10-30-00",
      "1234567890123456",
    ]) {
      const url = `https://app.example.com/area/${segment}/view`;
      expect(mask.text(url), segment).toBe(url);
    }
  });

  it("judges only whole segments of 16 to 23 characters", () => {
    expect(shortRandomSegment("x7Rx7Rx7Rb2Qb2Q")).toBe(false);
    expect(shortRandomSegment("x7Rx7Rx7Rb2Qb2Qbx7Rx7Rx7R")).toBe(false);
    expect(shortRandomSegment("x7Rx7Rx7Rb2Qb2Q.b")).toBe(false);
  });
});
