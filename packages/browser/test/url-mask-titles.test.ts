import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";
import { tokenLike } from "../src/storage-mask.js";
import { UrlMask } from "../src/url-mask.js";

/**
 * A masked path segment is hidden in the rest of the text (a page title, say) only when the
 * segment before it names a credential or a one-time link. Elsewhere it is hidden inside URLs
 * only, so a page's own name that passes the random rule does not take a page title with it.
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

describe("path segments and the rest of the text", () => {
  it("masks a plain path's segment in the URL, and leaves the page title that repeats it", () => {
    const r = new Redactor();
    for (const name of ["QuietHarborLanternSilver", "SilverMeadowArchiveOverview"]) {
      const out = r.text(`- 0: (current) [${name}](https://app.example.com/area/${name}/view)`);
      expect(out, name).toMatch(
        new RegExp(
          `^- 0: \\(current\\) \\[${name}\\]\\(https://app\\.example\\.com/area/\\[masked:[\\w-]+\\]/view\\)$`,
        ),
      );
      expect(r.text(`Page title: ${name}`)).toBe(`Page title: ${name}`);
    }
  });

  it("hides everywhere a segment after one that names a credential or a one-time link", () => {
    const r = new Redactor();
    const before = [
      "reset",
      "Magic",
      "invite",
      "verify",
      "confirm",
      "activate",
      "token",
      "login",
      "share",
      "password-reset",
      "session",
    ];
    for (const [i, word] of before.entries()) {
      const secret = `Zq8Lw3Vn5Rt2Yp7Kd4H${String.fromCharCode(97 + i)}`;
      expect(r.text(`https://app.example.com/${word}/${secret}`), word).toMatch(
        new RegExp(`/${word}/\\[masked:[\\w-]+\\]$`),
      );
      expect(r.text(`Your link: ${secret}`), word).not.toContain(secret);
    }
  });

  it("hides a value under a credential's name, and a vault value, in the rest of the text too", () => {
    const r = new Redactor();
    r.add("SilverMeadowArchive", "app password");
    expect(r.text("https://app.example.com/cb?session=QuietHarborLantern&page=2")).toMatch(
      /session=\[masked:[\w-]+\]&page=2/,
    );
    expect(r.text("Your session: QuietHarborLantern")).not.toContain("QuietHarborLantern");
    for (const text of ["https://app.example.com/area/SilverMeadowArchive", "Page title: SilverMeadowArchive"]) {
      const out = r.text(text);
      expect(out, text).not.toContain("SilverMeadowArchive");
      expect(out, text).toContain("[vault: app password]");
    }
  });

  it("exempts no random base62 or base64url token of 16, 24, 32 or 64 characters in a path", () => {
    // 12,500 per alphabet and length here, about 3 s; the PR records the sweep of 1,000,000 per
    // alphabet and length with the same seed. A segment is masked exactly when the random rule
    // (`tokenLike`) calls it random: no shape of name is let through.
    const next = random(20261211);
    const exempt: string[] = [];
    for (const alphabet of [BASE62, BASE64URL])
      for (const length of [16, 24, 32, 64]) {
        const mask = new UrlMask(() => {});
        for (let i = 0; i < 12_500; i++) {
          let t = "";
          for (let k = 0; k < length; k++) t += alphabet[Math.floor(next() * alphabet.length)];
          if (tokenLike(t) && mask.text(`https://app.example.com/area/${t}/view`).includes(t)) exempt.push(t);
        }
      }
    expect(exempt).toEqual([]);
  });
});
