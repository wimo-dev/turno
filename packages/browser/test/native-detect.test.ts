import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KINDS, MIN_PAGE_UNITS, type WidgetKind, scanHtml as twinScan } from "../src/captcha-core/detect.js";
import { scanHtml } from "../src/native-core.js";
import { captchaPages } from "./helpers/captcha-fixture.js";

/**
 * The widget scan, the addon against its twin. The oracle runs on the fixture pages (one per
 * widget), on the same pages in other cases, on ordinary pages, on pages still loading, and on
 * generated pages that hold two widgets, a marker split by a tag or a marker in a script.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
const addon = existsSync(file)
  ? (createRequire(import.meta.url)(file) as { scanHtml(html: string): number })
  : undefined;

const PAD = " ".repeat(MIN_PAGE_UNITS + 40);

/** A small deterministic generator: a test with the same seed reads the same pages. */
function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MARKER_SAMPLES: Record<WidgetKind, string> = {
  turnstile: '<div class="cf-turnstile" data-sitekey="x"></div>',
  recaptcha: '<div class="g-recaptcha" data-sitekey="x"></div>',
  hcaptcha: '<div class="h-captcha" data-sitekey="x"></div>',
  friendlycaptcha: '<div class="frc-captcha" data-sitekey="x"></div>',
  geetest: '<script src="https://static.geetest.com/v4/gt4.js"></script>',
  datadome: '<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>',
  perimeterx: '<div id="px-captcha"></div>',
};

describe("the widget scan", () => {
  it("reads the fixture pages like the twin", () => {
    for (const page of Object.values(captchaPages())) {
      expect(scanHtml(page)).toBe(twinScan(page));
    }
    const fixture = captchaPages();
    expect(twinScan(fixture["/turnstile"]!)).toBe("turnstile");
    expect(twinScan(fixture["/recaptcha"]!)).toBe("recaptcha");
    expect(twinScan(fixture["/hcaptcha"]!)).toBe("hcaptcha");
    expect(twinScan(fixture["/friendly"]!)).toBe("friendlycaptcha");
    expect(twinScan(fixture["/geetest"]!)).toBe("geetest");
    expect(twinScan(fixture["/datadome"]!)).toBe("datadome");
    expect(twinScan(fixture["/perimeterx"]!)).toBe("perimeterx");
    expect(twinScan(fixture["/"]!)).toBeUndefined();
  });

  it("leaves a page still loading unread", () => {
    expect(scanHtml("<div class=cf-turnstile")).toBeUndefined();
    expect(scanHtml(`<div class=cf-turnstile>${"x".repeat(MIN_PAGE_UNITS)}`)).toBe("turnstile");
  });

  it("agrees with the twin on generated pages", () => {
    const random = mulberry32(7);
    const pieces = [
      ...Object.values(MARKER_SAMPLES),
      "<p>hello</p>",
      "<script>gt4.js</script>",
      "<DIV CLASS=CF-TURNSTILE></DIV>",
      "<span>G-Recaptcha</span>",
      "hcaptcha",
      "<iframe src='https://challenges.cloudflare.com/turnstile/v0/api.js'></iframe>",
    ];
    for (let i = 0; i < 2000; i++) {
      let body = "";
      const count = 1 + Math.floor(random() * 4);
      for (let k = 0; k < count; k++) body += pieces[Math.floor(random() * pieces.length)]!;
      const html = `<!doctype html><html><body>${body}${PAD}</body></html>`;
      expect(scanHtml(html), html).toBe(twinScan(html));
    }
  });

  it.runIf(addon)("gives the same kind index as the twin on every fixture", () => {
    for (const page of Object.values(captchaPages())) {
      const at = addon!.scanHtml(page);
      expect(at).toBe(twinScan(page) === undefined ? -1 : KINDS.indexOf(twinScan(page)!));
    }
  });
});
