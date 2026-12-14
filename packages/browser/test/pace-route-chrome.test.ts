import { type Browser, type BrowserContext, type Page, chromium } from "patchright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PaceGate } from "../src/pace-gate.js";
import { PaceRoute } from "../src/pace-route.js";
import type { PaceSettings } from "../src/pace.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The pace's route in a real Chrome (headless). The sites are answered by a route registered
 * before it, as upstream's routes are, so no network is needed.
 */

const reason = chromeUnavailable();
let home: Sandbox;
let browser: Browser;
let context: BrowserContext | undefined;
let page: Page;
beforeAll(async () => {
  if (reason) return;
  home = sandbox();
  browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
});
afterAll(async () => {
  await browser?.close();
  home?.cleanup();
});
afterEach(() => {
  vi.restoreAllMocks();
  return context?.close();
});

async function paced(pace: PaceSettings) {
  context = await browser.newContext();
  const headers = { "access-control-allow-origin": "*" };
  await context.route("http://*.test/**", (r) =>
    r.fulfill({ contentType: "text/html", headers, body: "<title>site</title>" }),
  );
  const gate = new PaceGate(pace, `${home.home}/state/pace-${Math.random()}.json`);
  const route = await new PaceRoute(context, gate, () => "s").install();
  page = await context.newPage();
  return { gate, route };
}

const took = async (go: () => Promise<unknown>, t0 = Date.now()) => (await go(), Date.now() - t0);

describe.skipIf(reason)(`the pace's route in Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("holds a navigation until its slot, and tells for how long and why", async () => {
    const { gate, route } = await paced({ budgets: [{ match: "site.test", limit: 1, window: "8s" }] });
    await page.goto("http://site.test/a");
    const ms = await took(() => page.goto("http://site.test/b"));
    const held = /^held a navigation to site\.test\/b (\d\.\d)s: budget site\.test allows 1 per 8s$/;
    const texts = route.take().map((e) => e.text);
    expect(texts).toEqual([expect.stringMatching(held)]);
    // Held as long as it says, which counts from when /a passed the route, not from when its goto ended.
    const said = Number(texts[0]!.match(held)![1]) * 1_000;
    const timely = [said >= 2_000, ms >= said - 50, gate.heldMs("s", 0) >= said - 50];
    expect([...timely, gate.holding()]).toEqual([true, true, true, false]);
  });

  it("holds what a route added later answers, and stops a slot past the longest hold", async () => {
    const once = { match: "site.test/once", limit: 1, window: "1h" };
    const { route } = await paced({ budgets: [once, { match: "site.test/mock", limit: 1, window: "2s" }] });
    // Added later, as browser_route adds one: it answers without falling back, so the pace goes first again.
    await context!.route("http://site.test/mock", (r) =>
      r.fulfill({ contentType: "text/html", body: "<title>mock</title>" }),
    );
    await route.install();
    await page.goto("http://site.test/mock");
    expect(await took(() => page.goto("http://site.test/mock"))).toBeGreaterThanOrEqual(1_500);
    expect(await page.title()).toBe("mock");
    await page.goto("http://site.test/once");
    await expect(page.goto("http://site.test/once")).rejects.toThrow(/ERR_ABORTED/);
    const limit =
      /^PACE_LIMIT: site\.test\/once waits for budget site\.test\/once allows 1 per 1h; its next slot is in 3600s \(\d{4}-/;
    expect(route.take().map((e) => e.error)).toEqual([undefined, expect.stringMatching(limit)]);
  });

  it("aborts a navigation or a fetch its refuse check names, before it takes a slot", async () => {
    const { gate, route } = await paced({ budgets: [{ match: "blocked.test", limit: 1, window: "1h" }] });
    gate.refuse = (url) => (new URL(url).hostname === "blocked.test" ? "blocked.test is cooling down" : undefined);
    // An image is neither a navigation nor a fetch: the check does not see it.
    await page.goto("http://site.test/");
    await page.setContent('<img src="http://blocked.test/x.png">');
    const fetched = await page.evaluate(() => fetch("http://blocked.test/api").then(() => "answered", String));
    expect(fetched).toMatch(/TypeError/);
    await expect(page.goto("http://blocked.test/")).rejects.toThrow(/ERR_ABORTED/);
    // A click whose navigation is stopped keeps its page.
    await page.setContent('<a href="http://blocked.test/">go</a>');
    await page.click("a");
    expect([page.url(), await page.locator("a").count()]).toEqual(["http://site.test/", 1]);
    expect(route.take().map((e) => e.error)).toEqual(Array(3).fill("blocked.test is cooling down"));
    gate.refuse = undefined;
    expect(gate.reserve("http://blocked.test/", false)!.at).toBeLessThanOrEqual(Date.now());
    // A check that throws stops the request, with why (whatever it throws).
    gate.refuse = () => {
      throw "the check broke";
    };
    await expect(page.goto("http://site.test/c")).rejects.toThrow(/ERR_ABORTED/);
    expect(route.take().map((e) => e.error)).toEqual(["PACE_ERROR: the check broke"]);
  });

  it("ends a hold when its page or context closes or its navigation is replaced, and holds no fetch", async () => {
    const { gate, route } = await paced({ budgets: [{ match: "site.test", limit: 1, window: "4s" }] });
    await page.goto("http://site.test/a");
    // A fetch is not a navigation: its budget does not hold it.
    expect(await took(() => page.evaluate(() => fetch("http://site.test/api")))).toBeLessThan(1_000);
    const set = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const held = page.goto("http://site.test/b").catch(String);
    await expect.poll(() => gate.holding()).toBe(true);
    // The hold's timer: the 4s window, less the moments since /a went.
    const timers = set.mock.results
      .filter((_, i) => Number(set.mock.calls[i]![1]) > 3_100 && Number(set.mock.calls[i]![1]) <= 4_000)
      .map((r) => r.value);
    await page.close();
    expect(await took(() => expect.poll(() => gate.holding(), { interval: 20 }).toBe(false))).toBeLessThan(200);
    expect([await held, route.take()]).toEqual([expect.stringMatching(/ERR_ABORTED|closed/), []]);
    // It never went: its slot is given back, and nothing is left listening or timing it.
    expect(gate.reserve("http://site.test/x", false)!.at - Date.now()).toBeLessThan(4_000);
    expect([
      (context as unknown as { listenerCount(e: string): number }).listenerCount("requestfailed"),
      timers.length === 1 && cleared.mock.calls.some(([c]) => c === timers[0]),
    ]).toEqual([0, true]);
    // Replaced by another navigation in its tab: the held one fails, and its hold ends.
    page = await context!.newPage();
    const replaced = page.goto("http://site.test/c").catch(String);
    await expect.poll(() => gate.holding()).toBe(true);
    await page.goto("http://other.test/");
    expect(await took(() => expect.poll(() => gate.holding(), { interval: 20 }).toBe(false))).toBeLessThan(200);
    expect([await replaced, route.take()]).toEqual([expect.stringMatching(/ERR_ABORTED|interrupted/), []]);
    void page.goto("http://site.test/d").catch(() => {});
    await expect.poll(() => gate.holding()).toBe(true);
    await context!.close();
    expect(gate.holding()).toBe(false);
  });
});
