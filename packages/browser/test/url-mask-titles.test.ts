import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";
import { tokenLike } from "../src/storage-mask.js";
import { UrlMask } from "../src/url-mask.js";

/**
 * A masked path segment is hidden in the rest of the text (a page title, say) only when a segment
 * before it names a credential or a link secret's word. Elsewhere it is hidden inside URLs only, so
 * a page's own name that passes the random rule does not take a page title with it.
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

/** A distinct random-looking token for case `i`. */
function token(i: number): string {
  return `Zq8Lw3Vn5Rt2Yp7K${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}d4Hx`;
}

describe("path segments and the rest of the text", () => {
  it("masks a plain path's segment in the URL, and leaves the page title that repeats it, listed again", () => {
    const r = new Redactor();
    for (const name of ["QuietHarborLanternSilver", "SilverMeadowArchiveOverview"]) {
      const line = `- 0: (current) [${name}](https://app.example.com/area/${name}/view)`;
      r.text(line);
      // Learned values apply from the next call: the tab list shown a second time is the case.
      expect(r.text(line), name).toMatch(
        new RegExp(
          `^- 0: \\(current\\) \\[${name}\\]\\(https://app\\.example\\.com/area/\\[masked:[\\w-]+\\]/view\\)$`,
        ),
      );
    }
  });

  it("hides everywhere a segment after any earlier one that names a credential or a link secret's word", () => {
    const r = new Redactor();
    const paths = [
      "accounts/reset/MQ/{t}/",
      "email/verify/123/{t}",
      "invite/acme/{t}",
      "share/42/{t}",
      "Reset/{t}",
      "password-reset/{t}",
      "session/{t}",
      "magic-link/{t}",
      "magiclink/{t}",
      "verified/{t}",
      "s/{t}",
      "d/{t}/edit",
      "dl/{t}",
      "download/{t}",
      "files/{t}",
      "attachments/{t}",
      "webhooks/{t}",
      "hooks/a/{t}",
      "callback/{t}",
      "unsubscribe/{t}",
      "join/{t}",
      "accept/{t}",
      "claim/{t}",
      "guest/{t}",
      "signin/{t}",
      "sign-in/{t}",
      "access/{t}",
      "pay/{t}",
    ];
    for (const [i, path] of paths.entries()) {
      const secret = token(i);
      const out = r.text(`https://app.example.com/${path.replace("{t}", secret)}`);
      expect(out, path).not.toContain(secret);
      expect(r.text(`Your link: ${secret}`), path).not.toContain(secret);
    }
  });

  it("learns a value met first in a plain path once it shows up under a credential's name or a link word", () => {
    const r = new Redactor();
    const [a, b] = [token(40), token(41)];
    r.text(`https://app.example.com/area/${a}/view`);
    r.text(`https://app.example.com/api?session=${a}`);
    expect(r.text(`Your code: ${a}`)).not.toContain(a);
    r.text(`https://app.example.com/area/${b}/view`);
    r.text(`https://app.example.com/reset/${b}`);
    expect(r.text(`Your code: ${b}`)).not.toContain(b);
  });

  it("shows in the text a segment masked in a plain path or at the root: the cost of a readable title", () => {
    const r = new Redactor();
    for (const [i, path] of ["area/{t}/view", "docs/{t}", "{t}"].entries()) {
      const secret = token(50 + i);
      const url = `https://app.example.com/${path.replace("{t}", secret)}`;
      expect(r.text(url), path).not.toContain(secret);
      expect(r.text(`Your link: ${secret}`), path).toBe(`Your link: ${secret}`);
    }
  });

  it("counts a short link word only as the whole segment, and a link's host as no segment", () => {
    const r = new Redactor();
    const shown = ["x-s/{t}", "s1/{t}", "re-set/{t}", "d-l/{t}", "sign_in/{t}"];
    const hidden = ["S/{t}", "Sign-In/{t}", "magic-link/{t}"];
    for (const [i, path] of [...shown, ...hidden].entries()) {
      const secret = token(60 + i);
      expect(r.text(`https://app.example.com/${path.replace("{t}", secret)}`), path).not.toContain(secret);
      const out = r.text(`Your link: ${secret}`);
      if (shown.includes(path)) expect(out, path).toBe(`Your link: ${secret}`);
      else expect(out, path).not.toContain(secret);
    }
    const t = token(70);
    expect(r.text(`<a href="//files.example.com/${t}/view">`)).not.toContain(t);
    expect(r.text(`Your link: ${t}`)).toBe(`Your link: ${t}`);
  });

  it("masks a path of 5,000 random segments in time that grows with its length, not its square", () => {
    const next = random(5000);
    const segments = Array.from({ length: 5_000 }, () => {
      let t = "";
      for (let k = 0; k < 20; k++) t += BASE62[Math.floor(next() * BASE62.length)];
      return t;
    });
    // No earlier segment names a link secret, so a check per earlier segment would read them all.
    const url = `https://app.example.com/area/${segments.join("/")}`;
    const mask = new UrlMask(() => {});
    mask.text(url);
    // Best of three after a warm-up. One pass took about 0.25 s here; a check per earlier segment
    // took 2.8 s at 1,000 segments and 5.1 s at 2,000, so the bound sits far from both.
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      mask.text(url);
      best = Math.min(best, performance.now() - start);
    }
    expect(best).toBeLessThan(5_000);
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

  it("exempts no random base62 or base64url token from masking in a path", () => {
    // Learning is what changed, not masking, so 0 here holds by construction: this guards against a
    // future exemption. A segment is masked exactly when `tokenLike` calls it random.
    const next = random(20261211);
    const exempt: string[] = [];
    for (const alphabet of [BASE62, BASE64URL])
      for (const length of [16, 24, 32, 64]) {
        const mask = new UrlMask(() => {});
        for (let i = 0; i < 2_500; i++) {
          let t = "";
          for (let k = 0; k < length; k++) t += alphabet[Math.floor(next() * alphabet.length)];
          if (tokenLike(t) && mask.text(`https://app.example.com/area/${t}/view`).includes(t)) exempt.push(t);
        }
      }
    expect(exempt).toEqual([]);
  });
});
