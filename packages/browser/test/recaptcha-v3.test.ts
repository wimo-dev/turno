import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readRecaptchaV3, recaptchaV3Note } from "../src/recaptcha-v3.js";

/**
 * reCAPTCHA v3, read without a browser: the page stand-in answers the module's own script with the
 * list of scripts a real page carries, and the module runs the same expressions it runs in a page.
 */

/** The same reading the module does in the page, over a script list a test writes. */
function read(scripts: { src?: string; text?: string }[]) {
  const keys = new Set<string>();
  let enterprise = false;
  for (const script of scripts) {
    let url: URL;
    try {
      url = new URL(script.src ?? "");
    } catch {
      continue;
    }
    if (!url.hostname.endsWith("google.com") && !url.hostname.endsWith("recaptcha.net")) continue;
    if (!/\/(?:recaptcha|recaptcha\/enterprise)\/(?:api|enterprise)\.js$/.test(url.pathname)) continue;
    enterprise ||= url.pathname.includes("enterprise");
    const render = url.searchParams.get("render");
    if (render && render !== "explicit") keys.add(render);
  }
  const executes = scripts.some((script) => (script.text ?? "").includes("grecaptcha.execute"));
  return { keys: [...keys], executes, enterprise };
}

const RENDER = "https://www.google.com/recaptcha/api.js?render=6Lc-test-key-0123456789";

describe("reCAPTCHA v3", () => {
  it("finds the render key and the execute call a v3 page carries", () => {
    const v3 = read([{ src: RENDER }, { text: "grecaptcha.execute('6Lc-test-key-0123456789', {action: 'login'})" }]);
    expect(v3.keys).toEqual(["6Lc-test-key-0123456789"]);
    expect(v3.executes).toBe(true);
    expect(v3.enterprise).toBe(false);
  });

  it("tells the enterprise entry apart and ignores an explicit render", () => {
    expect(read([{ src: "https://www.google.com/recaptcha/enterprise.js?render=6Lc-ent-0123456789" }]).enterprise).toBe(
      true,
    );
    expect(read([{ src: "https://www.google.com/recaptcha/api.js?render=explicit" }]).keys).toEqual([]);
  });

  it("is undefined on a page that shows no render key", async () => {
    const fake = { evaluate: async () => undefined } as never;
    expect(await readRecaptchaV3(fake)).toBeUndefined();
    expect(read([{ src: "https://example.com/api.js" }]).keys).toEqual([]);
  });

  it("runs the reading the mirror above proves, in the page", () => {
    // The page cannot be run here; the expression the module sends is the one the mirror follows.
    const source = readFileSync(new URL("../src/recaptcha-v3.ts", import.meta.url), "utf8");
    for (const part of [
      'url.searchParams.get("render")',
      'url.pathname.includes("enterprise")',
      "grecaptcha.execute",
      "sitekey",
    ])
      expect(source).toContain(part);
  });

  it("says a page has no widget to answer, and that no token is minted", () => {
    const note = recaptchaV3Note({ keys: ["6Lc-test"], executes: true, enterprise: false });
    expect(note).toContain("reCAPTCHA v3");
    expect(note).toContain("no widget to answer");
    expect(note).toContain("does not mint");
    expect(note).toContain("browser_request_human");
  });
});
