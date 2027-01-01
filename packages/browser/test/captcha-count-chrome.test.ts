import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findWidgets } from "../src/captcha.js";
import { chromeExecutable, chromeUnavailable } from "./helpers/chrome.js";

/**
 * The page's own finder, run in Chrome against real markup: the count names widgets the way the
 * page shows them, so the finder has to see one hCaptcha as one, two reCAPTCHAs in one form as
 * two, and the widget higher on the page first. The mock in captcha.test.ts hands a list back and
 * never runs this, which is how the counting of an hCaptcha's challenge frame got through once.
 */

// The installed Chrome when there is one (what the other suites start), else the browser
// patchright ships for CI, where Chrome is not installed but that one is.
const installed = chromeExecutable();
const reason = installed === undefined ? undefined : chromeUnavailable();

let browser: Browser;
const opened: Page[] = [];

beforeAll(async () => {
  if (reason) return;
  browser = await chromium.launch(installed === undefined ? { headless: true } : { channel: "chrome", headless: true });
}, 60_000);

afterAll(async () => {
  for (const page of opened) await page.close().catch(() => undefined);
  await browser?.close();
});

const open = async (body: string) => {
  const page = await browser.newPage();
  opened.push(page);
  await page.setContent(`<!doctype html><html><body>${body}</body></html>`);
  return page;
};

/** What a widget of an hCaptcha looks like: its checkbox frame inside the element, and its
 * challenge frame, which arrives in a div of its own on <body> and carries the key in its hash. */
const hcaptcha = (key: string, top: number) => `
  <div class="h-captcha" data-sitekey="${key}" style="display:block;margin-top:${top}px">
    <iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=1&sitekey=${key}" width="300" height="78"></iframe>
  </div>
  <div style="position:absolute;top:${top}px">
    <iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge&id=1&sitekey=${key}" width="0" height="0"></iframe>
  </div>`;

const recaptcha = (key: string, top: number) => `
  <div class="g-recaptcha" data-sitekey="${key}" style="display:block;margin-top:${top}px"></div>
  <iframe src="https://www.google.com/recaptcha/api2/anchor?k=${key}&size=normal" width="304" height="78" style="display:block"></iframe>`;

describe.skipIf(reason)("the page's finder in Chrome", () => {
  it("reads one hCaptcha as one, not its challenge frame as a second", async () => {
    const page = await open(hcaptcha("k-one", 10));
    const found = await findWidgets(page);
    expect(found.map((w) => w.kind)).toEqual(["hcaptcha"]);
    expect(found[0]?.invisible).toBeUndefined();
  }, 60_000);

  it("reads two reCAPTCHAs in one form as two, even with one key", async () => {
    const page = await open(`<form>${recaptcha("k-shared", 10)}${recaptcha("k-shared", 120)}</form>`);
    const found = await findWidgets(page);
    expect(found.filter((w) => w.kind === "recaptcha")).toHaveLength(2);
  }, 60_000);

  it("places the widget higher on the page first, whatever the markup order", async () => {
    // Two reCAPTCHAs, the second one written first in the markup and shown above: its frame
    // sits inside its element, so its place is where that element is, not where the frames are.
    // Laid out absolutely: a rect reads the element's own top, whatever margin collapsing does.
    const first = await open(`<div style="position:relative;height:400px">
      <div class="g-recaptcha" data-sitekey="k-b" style="position:absolute;top:10px;left:0"></div>
      <div class="g-recaptcha" data-sitekey="k-a" style="position:absolute;top:200px;left:0"></div>
      <iframe src="https://www.google.com/recaptcha/api2/anchor?k=k-a&size=normal" width="304" height="78" style="position:absolute;top:200px"></iframe>
      <iframe src="https://www.google.com/recaptcha/api2/anchor?k=k-b&size=normal" width="304" height="78" style="position:absolute;top:10px"></iframe>
    </div>`);
    const found = await findWidgets(first);
    const low = found.find((w) => w.siteKey === "k-a");
    const high = found.find((w) => w.siteKey === "k-b");
    expect(high?.order).toBeLessThan(low?.order ?? -1);
  }, 60_000);
});
