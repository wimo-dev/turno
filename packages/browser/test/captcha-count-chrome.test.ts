import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findWidgets } from "../src/captcha.js";
import { chromeExecutable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The page's own finder, run in Chrome against real markup: the count names widgets the way the
 * page shows them, so the finder has to read one hCaptcha as one, whether the page declared it or
 * drew it from script, two reCAPTCHAs in one form as two, and the widget higher up first. The mock
 * in captcha.test.ts hands a list back and never runs this, which is how an hCaptcha's challenge
 * frame was counted once as a second widget.
 */

// The installed Chrome, the one every other Chrome suite looks for. Without one the cases
// skip, as those suites do: the browser is CI's to provide, not this machine's to run.
const installed = chromeExecutable();

let home: Sandbox;
let browser: Browser;
const opened: Page[] = [];

beforeAll(async () => {
  if (installed === undefined) return;
  // Chrome keeps its crash reports, fontconfig cache and pki store under HOME: a throwaway one,
  // as every other Chrome suite here uses, so the run's own HOME stays untouched.
  home = sandbox();
  browser = await chromium.launch({ channel: "chrome", headless: true, env: home.env });
}, 60_000);

afterAll(async () => {
  for (const page of opened) await page.close().catch(() => undefined);
  await browser?.close();
  home?.cleanup();
});

/** A page with its frames answered locally: the finder reads `src` alone, and no request leaves. */
const open = async (body: string) => {
  const page = await browser.newPage();
  opened.push(page);
  await page.route("**/*", (route) => route.fulfill({ status: 200, body: "" }));
  await page.setContent(`<!doctype html><html><body>${body}</body></html>`);
  return page;
};

const frame = (site: string, hash: string, top: number) =>
  `<iframe src="https://${site}/captcha/v1/abc/static/hcaptcha.html#${hash}" width="300" height="78" style="position:absolute;top:${top}px"></iframe>`;

/** The way hCaptcha draws itself: a checkbox frame and, on <body>, its challenge frame. */
const hcaptchaFrames = (key: string, top: number) =>
  `${frame("newassets.hcaptcha.com", `frame=checkbox&id=1&sitekey=${key}`, top)}${frame("newassets.hcaptcha.com", `frame=challenge&id=1&sitekey=${key}`, top)}`;

/** The way the page declares an hCaptcha: the checkbox frame lands inside the element. */
const declaredHcaptcha = (key: string, top: number) => `
  <div class="h-captcha" data-sitekey="${key}" style="position:absolute;top:${top}px;left:0;width:300px">
    ${frame("newassets.hcaptcha.com", `frame=checkbox&id=1&sitekey=${key}`, 0)}
  </div>
  <div style="position:absolute;top:${top}px;left:320px">${frame("newassets.hcaptcha.com", `frame=challenge&id=1&sitekey=${key}`, 0)}</div>`;

/** The way reCAPTCHA declares itself: the anchor frame inside the element of the same key. */
const declaredRecaptcha = (key: string, top: number) => `
  <div class="g-recaptcha" data-sitekey="${key}" style="position:absolute;top:${top}px;left:0;width:304px;height:78px">
    <iframe src="https://www.google.com/recaptcha/api2/anchor?k=${key}&size=normal" width="304" height="78"></iframe>
  </div>`;

describe.skipIf(installed === undefined)("the page's finder in Chrome", () => {
  it("reads a declared hCaptcha as one, not its challenge frame as a second", async () => {
    const page = await open(declaredHcaptcha("k-declared", 10));
    const found = await findWidgets(page);
    expect(found.map((w) => w.kind)).toEqual(["hcaptcha"]);
  }, 60_000);

  it("reads an hCaptcha drawn from script as one, not its challenge frame as a second", async () => {
    // No .h-captcha element, as hcaptcha.render and its React wrapper draw it: both frames carry
    // the key, and the challenge frame is still the same widget.
    const page = await open(hcaptchaFrames("k-script", 10));
    const found = await findWidgets(page);
    expect(found.map((w) => w.kind)).toEqual(["hcaptcha"]);
  }, 60_000);

  it("reads two reCAPTCHAs in one form as two, even with one key", async () => {
    const page = await open(
      `<form style="position:relative;height:300px">${declaredRecaptcha("k-shared", 10)}${declaredRecaptcha("k-shared", 150)}</form>`,
    );
    const found = await findWidgets(page);
    expect(found.filter((w) => w.kind === "recaptcha")).toHaveLength(2);
  }, 60_000);

  it("places the widget higher on the page first, a declared one and a drawn one alike", async () => {
    // Laid out absolutely, so a rect reads the element's own top. The declared reCAPTCHA is
    // written second and shown above the hCaptcha drawn from script below it.
    const page = await open(`<div style="position:relative;height:400px">
      <div style="position:absolute;top:200px;left:0;width:300px">${hcaptchaFrames("k-low", 0)}</div>
      ${declaredRecaptcha("k-high", 10)}
    </div>`);
    const found = await findWidgets(page);
    const high = found.find((w) => w.siteKey === "k-high");
    const low = found.find((w) => w.siteKey === "k-low");
    expect(high?.order).toBeLessThan(low?.order ?? -1);
  }, 60_000);
});
