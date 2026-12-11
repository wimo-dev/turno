import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";
import { randomSegment } from "../src/storage-mask.js";
import { UrlMask } from "../src/url-mask.js";

/**
 * A random path segment of 16 to 23 characters reads a mark even when some of its characters
 * repeat (`randomSegment`). The sweep is seeded, so a failure names a token that fails again.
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

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = UPPER.toLowerCase();
const DIGITS = "0123456789";
const ALPHABETS: Record<string, string> = {
  base62: UPPER + LOWER + DIGITS,
  base64url: `${UPPER}${LOWER}${DIGITS}-_`,
  "hex (lowercase)": `${DIGITS}abcdef`,
  "hex (uppercase)": `${DIGITS}ABCDEF`,
  base32: `${UPPER}234567`,
  base36: LOWER + DIGITS,
};
const SEED = 20261211;
const LENGTHS = [16, 17, 18, 19, 20, 21, 22, 23, 24, 32, 64];
/** Tokens per alphabet and length: 1,000,000 with `TURNO_SLOW_TESTS=1` (about 30 minutes), else 2,000. */
const PER_ROW = process.env.TURNO_SLOW_TESTS === "1" ? 1_000_000 : 2_000;

describe("short random path segments", () => {
  it(
    `masks every random ${Object.keys(ALPHABETS).join(", ")} token of ${LENGTHS.join(", ")} characters in a path (seed ${SEED})`,
    () => {
      const next = random(SEED);
      const rows: string[] = [];
      const shown: string[] = [];
      for (const [name, alphabet] of Object.entries(ALPHABETS))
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
    PER_ROW > 2_000 ? 3_600_000 : 60_000,
  );

  it("masks short tokens, one-case letters with or without dashes, slugs with a digit or a capital, and numbers of 16 to 19 digits", () => {
    const mask = new UrlMask(() => {});
    for (const segment of [
      "x7Rx7Rx7Rb2Qb2Qb",
      "7c3a7c3a7c3a7c3a",
      "QZKVBTRMWPLXHFJD",
      "kx-qmzb_wfplrtah",
      "getting-started-guide",
      "ANNUAL_REPORT_DRAFT",
      "privacypolicyupdate",
      "privacypolicyupdateforeveryone",
      "a-longer-guide-to-getting-started-2",
      "Getting-Started-With-Our-Product",
      "1234567890123456",
      "1234567890123456789",
      "Ab3dE5fG7hJ9kL1+mN==",
    ]) {
      expect(mask.text(`https://app.example.com/area/${segment}/view`), segment).toMatch(
        /\/area\/\[masked:[\w-]+\]\/view$/,
      );
    }
  });

  it("keeps a timestamp, a dated path and a shorter or longer slug readable", () => {
    const mask = new UrlMask(() => {});
    for (const segment of [
      "20261211T103000Z",
      "20261211t103000z",
      "2026-12-11T10-30-00",
      "2026-12-11-10-30-00",
      "getting-started",
      "a-longer-guide-to-getting-started",
    ]) {
      const url = `https://app.example.com/area/${segment}/view`;
      expect(mask.text(url), segment).toBe(url);
    }
  });

  it("judges whole segments of 16 characters or more, and leaves a UUID and a long slug readable", () => {
    expect(randomSegment("x7Rx7Rx7Rb2Qb2Q")).toBe(false);
    expect(randomSegment("x7Rx7Rx7Rb2Qb2Q.b")).toBe(false);
    expect(randomSegment("7c3a7c3a7c3a7c3a7c3a7c3a7c3a7c3a")).toBe(true);
    expect(randomSegment("a-longer-guide-to-getting-started")).toBe(false);
    const url = "https://app.example.com/orders/123e4567-e89b-12d3-a456-426614174000/view";
    expect(new UrlMask(() => {}).text(url)).toBe(url);
  });

  it("hides a segment it masks after a link secret's word in the rest of the text too", () => {
    const r = new Redactor();
    for (const [path, secret] of [
      ["reset", "x7Rx7Rx7Rb2Qb2Qb"],
      ["files", "7c3a7c3a7c3a7c3a"],
      ["invite/acme", "1234567890123456"],
    ]) {
      expect(r.text(`https://app.example.com/${path}/${secret}`), path).not.toContain(secret);
      expect(r.text(`Your link: ${secret}`), path).not.toContain(secret);
    }
    // After a plain segment, the URL only: the page title keeps a name that reads as a mark there.
    expect(r.text("https://app.example.com/area/getting-started-guide")).not.toContain("getting-started-guide");
    expect(r.text("Getting started: getting-started-guide")).toBe("Getting started: getting-started-guide");
  });

  it("reads a literal + in a path segment as the segment's own character, and as a slug's separator", () => {
    const mask = new UrlMask(() => {});
    for (const segment of ["x7Rx7Rx7Rb2Qb2Q+b", "x7Rx7Rx7Rb2Qb2Q%2Bb", "red+running+shoes"]) {
      expect(mask.text(`https://app.example.com/area/${segment}/view`), segment).toMatch(
        /\/area\/\[masked:[\w-]+\]\/view$/,
      );
    }
    const long = "https://app.example.com/area/red+running+shoes+for+everyone/view";
    expect(mask.text(long)).toBe(long);
    expect(randomSegment("red+running+shoes+for+everyone")).toBe(false);
  });

  it("hides a segment with a literal + after a link secret's word in the rest of the text too", () => {
    const r = new Redactor();
    for (const secret of ["Ab3dE5fG+7hJ9kL1mQ", "x7Rx7Rx7Rb2Qb2Q+b"]) {
      expect(r.text(`https://app.example.com/reset/${secret}`), secret).not.toContain(secret);
      expect(r.text(`Your link: ${secret}`), secret).not.toContain(secret);
    }
  });

  it("hides a learned segment in the rest of the text both as the page wrote it and decoded", () => {
    const r = new Redactor();
    expect(r.text("https://app.example.com/share/getting%2Dstarted%2Dguide")).not.toContain("guide");
    expect(r.text("Raw: getting%2Dstarted%2Dguide")).not.toContain("guide");
    expect(r.text("Decoded: getting-started-guide")).not.toContain("guide");
  });

  it("puts a short masked segment back when the agent passes the masked URL to a call", () => {
    let n = 0;
    const r = new Redactor({ markId: () => String(++n) });
    const shown = r.text("https://app.example.com/area/getting-started-guide/1234567890123456/x7Rx7Rx7Rb2Qb2Qb/view");
    expect(shown).toBe("https://app.example.com/area/[masked:1]/[masked:2]/[masked:3]/view");
    expect(r.restoreUrl(shown)).toBe(
      "https://app.example.com/area/getting-started-guide/1234567890123456/x7Rx7Rx7Rb2Qb2Qb/view",
    );
  });

  it("keeps a segment masked only by its shape as it is in what a recorded flow saves", () => {
    const r = new Redactor();
    const token = "Zt4kQ9wLr2Xm8Vb3Nc7Jd5Hs";
    const url = (path: string) => `https://app.example.com/${path}`;
    for (const path of ["payments/accept-a-payment-now", "flags/ENABLE_NEW_CHECKOUT", "posts/1234567890123456"]) {
      expect(r.text(url(path)), path).not.toBe(url(path));
      expect(r.flowText(url(path)), path).toBe(url(path));
    }
    // A random token, and a value after a link secret's word, keep their marks.
    expect(r.flowText(url(`area/${token}`))).not.toContain(token);
    expect(r.flowText(url("reset/7c3a7c3a7c3a7c3a"))).not.toContain("7c3a7c3a7c3a7c3a");
    expect(r.flowText(url("files/1234567890123456"))).not.toContain("1234567890123456");
    // Back on afterwards, and after a call that throws.
    expect(r.text(url("payments/accept-a-payment-now"))).not.toContain("accept-a-payment-now");
    const mask = new UrlMask(() => {});
    expect(() =>
      mask.withoutPathShapes(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(mask.text(url("payments/accept-a-payment-now"))).not.toContain("accept-a-payment-now");
  });
});
