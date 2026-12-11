import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";
import { UrlMask, readableWords } from "../src/url-mask.js";

/**
 * A path segment or a plainly named parameter made of readable words (`QuietHarborLantern`) is a
 * page's name, not a credential, and stays readable; a random token never reads as words. Seeded,
 * so the same tokens are drawn on every run.
 */

/** A small seeded generator, so a failure names a token that fails again. */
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
const BASE64URL = `${BASE62}-_`;
const LETTERS = BASE62.slice(0, 52);

function token(next: () => number, alphabet: string): string {
  const length = 16 + Math.floor(next() * 49);
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(next() * alphabet.length)];
  return out;
}

const mixedLetters = (t: string) => /^[A-Za-z_-]+$/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t);

describe("readable words in URLs", () => {
  it("keeps a path segment and a plain parameter made of words, and the page title that repeats one", () => {
    const r = new Redactor();
    for (const name of ["QuietHarborLantern", "SilverMeadowArchive", "TermsOfUseOverview", "Copper-River-Dashboard"]) {
      const url = `https://app.example.com/area/${name}?view=${name}&page=2`;
      expect(r.text(url), name).toBe(url);
      expect(r.text(`Page title: ${name}`)).toBe(`Page title: ${name}`);
    }
  });

  it("still masks a segment that is not only words", () => {
    const r = new Redactor();
    for (const segment of ["Xq7LmZp2Rt9WvKd4", "QuietHarborLantern2", "HarborXqzvLanternPlk", "QzxjkLanternHarborQ"]) {
      const out = r.text(`https://app.example.com/cb/${segment}/next`);
      expect(out, segment).not.toContain(segment);
      expect(out, segment).toMatch(/\/cb\/\[masked:[\w-]+\]\/next/);
    }
  });

  it("masks a value under a credential's name whatever its shape, inside and outside URLs", () => {
    const r = new Redactor();
    const out = r.text("https://app.example.com/cb?session=QuietHarborLantern&page=2");
    expect(out).toMatch(/session=\[masked:[\w-]+\]&page=2/);
    expect(r.text("Your session: QuietHarborLantern")).not.toContain("QuietHarborLantern");
  });

  it("hides a vault value that is a readable CamelCase word everywhere", () => {
    const r = new Redactor();
    r.add("SilverMeadowArchive", "app password");
    for (const text of [
      "https://app.example.com/area/SilverMeadowArchive?ref=SilverMeadowArchive",
      "Page title: SilverMeadowArchive",
    ]) {
      const out = r.text(text);
      expect(out, text).not.toContain("SilverMeadowArchive");
      expect(out, text).toContain("[vault: app password]");
    }
  });

  it("masks every one of 100,000 random base62 and base64url tokens of 16 to 64 characters", () => {
    const next = random(20261211);
    const mask = new UrlMask(() => {});
    let candidates = 0;
    let read = 0;
    const leaked: string[] = [];
    for (let i = 0; i < 100_000; i++) {
      const t = token(next, i % 2 ? BASE64URL : BASE62);
      if (mixedLetters(t)) candidates++;
      if (readableWords(t)) read++;
      // Half in a path segment, half under a plain parameter name.
      const url = i % 2 ? `https://app.example.com/cb/${t}/next` : `https://app.example.com/p?ref=${t}`;
      if (mask.text(url).includes(t)) leaked.push(t);
    }
    expect(leaked).toEqual([]);
    expect(read, `${candidates} of the tokens are letters only, upper and lower case; none reads as words`).toBe(0);
    // About 8 in 1,000 of these tokens are letters only: the ones the word rule judges at all.
    expect(candidates).toBeGreaterThan(500);
    console.info(
      `readable words: ${read} of ${candidates} letters-only mixed-case tokens among 100,000; none left unmasked`,
    );
  });

  it("reads few random letters-only mixed-case strings as words, the worst case for the rule", () => {
    const next = random(1211);
    let read = 0;
    for (let i = 0; i < 100_000; i++) if (readableWords(token(next, LETTERS))) read++;
    // Such a string is no token's shape (tokens hold digits or symbols): this bounds the rule.
    expect(read).toBeLessThanOrEqual(5);
    console.info(`readable words: ${read} of 100,000 random letters-only mixed-case strings`);
  });
});
