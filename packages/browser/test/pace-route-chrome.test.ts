import { type Browser, type BrowserContext, type Frame, type Page, chromium } from "patchright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PaceGate } from "../src/pace-gate.js";
import { type PaceEvent, PaceRoute, untag } from "../src/pace-route.js";
import { type HostPattern, parseHostPattern } from "../src/policy.js";
import { NavigationGuard } from "../src/policy-guard.js";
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

/** `late` delays what Chrome tells of a request over CDP by the ms it returns (a busy machine's order). */
type Late = (e: { request?: { url: string } }) => number;
async function paced(pace: PaceSettings, exempt?: (page: Page, url: string) => boolean, late?: Late) {
  context = await browser.newContext();
  const open = context.newCDPSession.bind(context);
  if (late)
    vi.spyOn(context, "newCDPSession").mockImplementation(async (target) => {
      const cdp = await open(target);
      const on = cdp.on.bind(cdp);
      cdp.on = ((event: never, fn: (e: never) => void) =>
        on(event, (e: never) => setTimeout(() => fn(e), late(e)))) as never;
      return cdp;
    });
  const headers = { "access-control-allow-origin": "*" };
  await context.route("http://*.test/**", (r) =>
    r.fulfill({ contentType: "text/html", headers, body: "<title>site</title>" }),
  );
  const gate = new PaceGate(pace, `${home.home}/state/pace-${Math.random()}.json`);
  const route = await new PaceRoute(context, gate, () => "s", undefined, exempt).install();
  page = await context.newPage();
  return { gate, route };
}

const took = async (go: () => Promise<unknown>, t0 = Date.now()) => (await go(), Date.now() - t0);

describe.skipIf(reason)(`the pace's route in Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("holds a navigation until its slot, and tells for how long and why", async () => {
    const { gate, route } = await paced({ budgets: [{ match: "site.test", limit: 1, window: "8s" }] });
    const t0 = Date.now();
    await page.goto("http://site.test/a");
    const ms = await took(() => page.goto("http://site.test/b"));
    const held = /^held a navigation to http:\/\/site\.test\/b (\d\.\d)s: budget site\.test allows 1 per 8s$/;
    const texts = route.take("s").map((e) => e.text);
    expect(texts).toEqual([expect.stringMatching(held)]);
    // Held as long as it says, which counts from when /a passed the route, not from when its goto ended.
    const said = Number(texts[0]!.match(held)![1]) * 1_000;
    const heldMs = gate.heldMs("s", 0);
    const shown = JSON.stringify({ said, ms, heldMs });
    expect(said, shown).toBeGreaterThanOrEqual(2_000);
    expect(ms, shown).toBeGreaterThanOrEqual(said - 50);
    // 50 ms of this is the rounding of the reported text; the rest is timer delay on a loaded machine.
    expect(heldMs, shown).toBeGreaterThanOrEqual(said - 250);
    expect(Date.now() - t0, shown).toBeGreaterThanOrEqual(7_990);
    expect(gate.holding()).toBe(false);
  });

  it("holds what a route added later answers, and stops a slot past the longest hold", async () => {
    const once = { match: "site.test/once", limit: 1, window: "1h" };
    const { route } = await paced({ budgets: [once, { match: "site.test/mock", limit: 1, window: "2s" }] });
    // Added later, as browser_route adds one: it answers without falling back, so the pace goes first again.
    await context!.route("http://site.test/mock", (r) =>
      r.fulfill({ contentType: "text/html", body: "<title>mock</title>" }),
    );
    await route.install();
    const twice = () => page.goto("http://site.test/mock").then(() => page.goto("http://site.test/mock"));
    expect(await took(twice)).toBeGreaterThanOrEqual(1_990);
    expect(await page.title()).toBe("mock");
    await page.goto("http://site.test/once");
    await expect(page.goto("http://site.test/once")).rejects.toThrow(/ERR_ABORTED/);
    const limit =
      /^PACE_LIMIT: http:\/\/site\.test\/once waits for budget site\.test\/once allows 1 per 1h; its next slot is in 3600s \(\d{4}-/;
    expect(route.take("s").map((e) => e.error)).toEqual([undefined, expect.stringMatching(limit)]);
  });

  it("registers the replacement pace route before removing the previous one", async () => {
    const { route } = await paced({ default: { interval: "1s" } });
    const add = vi.spyOn(context!, "route");
    const remove = vi.spyOn(context!, "unroute");

    await route.install();

    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(add.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]!);
    expect(add.mock.calls[0]![1]).not.toBe(remove.mock.calls[0]![1]);
  });

  it("counts a navigation once while both pace registrations are present", async () => {
    const { gate, route } = await paced({ budgets: [{ match: "site.test", limit: 1, window: "1h" }] });
    const add = context!.route.bind(context);
    const reserve = vi.spyOn(gate, "reserve");
    vi.spyOn(context!, "route").mockImplementationOnce(async (...args) => {
      const registration = await add(...args);
      await page.goto("http://site.test/");
      return registration;
    });

    await route.install();

    expect(reserve).toHaveBeenCalledTimes(1);
    expect(await page.title()).toBe("site");
  });

  it("keeps its route only while something is paced or cools down, or with the guard", async () => {
    // Chrome's reports 2.5 s late: with nothing paced, no request waits for one.
    const { gate, route } = await paced({}, undefined, () => 2_500);
    // Nothing paced and no cool-down: no route (the HTTP cache stays on), so the check is not asked.
    gate.refuse = (url) => (url.endsWith("/cool") ? "site.test is cooling down" : undefined);
    const cool = async (t0 = Date.now()) => {
      const got = await page.evaluate(() =>
        fetch("/cool")
          .then(() => "went")
          .catch(() => "stopped"),
      );
      return Date.now() - t0 < 1_000 ? got : "waited";
    };
    await page.goto("http://site.test/");
    expect([route.on, await cool()]).toEqual([false, "went"]);
    // A cool-down for 1.5 s: on from the next sync, off by itself as it ends.
    const until = Date.now() + 1_500;
    gate.cooling = () => until;
    await route.sync();
    expect([route.on, await cool()]).toEqual([true, "stopped"]);
    await expect.poll(() => route.on, { timeout: 3_000 }).toBe(false);
    expect([Date.now() >= until, await cool()]).toEqual([true, "went"]);
    // A cool-down cleared before its end: off at the next sync.
    const later = Date.now() + 60_000;
    gate.cooling = () => later;
    await route.sync();
    gate.cooling = () => undefined;
    expect([route.on, (await route.sync()).on]).toEqual([true, false]);
    // With the policy's guard, which turns the cache off anyway, it stays on.
    await route.install(true);
    await route.sync();
    expect([route.on, await cool()]).toEqual([true, "stopped"]);
  });

  it("registers its route once however syncs race, and ends with a closed context", async () => {
    const { gate, route } = await paced({});
    const paceRoutes = () =>
      (context as unknown as { _routes: { url: unknown }[] })._routes.filter((r) => r.url === "**");
    // Rounds of 10 syncs at once, each after a cool-down starts or is cleared: one route, as the last says.
    for (let round = 0; round < 20; round++) {
      const syncs: Promise<unknown>[] = [];
      for (let i = 0; i < 10; i++) {
        const until = Math.random() < 0.5 ? Date.now() + 60_000 : undefined;
        gate.cooling = () => until;
        syncs.push(route.sync(Math.random() < 0.3));
        if (Math.random() < 0.3) await new Promise((r) => setTimeout(r, Math.random() * 5));
      }
      await Promise.all(syncs);
      const on = gate.cooling?.() !== undefined;
      expect([route.on, paceRoutes().length]).toEqual([on, Number(on)]);
    }
    // A cool-down's timer goes with its context, and a sync after it keeps the route off.
    gate.cooling = () => Date.now() + 60_000;
    await route.sync();
    await context!.close();
    const ends = (route as unknown as { ends: { _destroyed: boolean } }).ends;
    expect([ends._destroyed, route.on, (await route.sync()).on]).toEqual([true, false, false]);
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
    expect(route.take("s").map((e) => e.error)).toEqual(Array(3).fill("blocked.test is cooling down"));
    gate.refuse = undefined;
    expect(gate.reserve("http://blocked.test/", false)!.at).toBeLessThanOrEqual(Date.now());
    // A check that throws stops the request, with why (whatever it throws).
    gate.refuse = () => {
      throw "the check broke";
    };
    await expect(page.goto("http://site.test/c")).rejects.toThrow(/ERR_ABORTED/);
    expect(route.take("s").map((e) => e.error)).toEqual(["PACE_ERROR: the check broke"]);
  });

  it("ends a hold when its page or context closes or its navigation is replaced", async () => {
    const { gate, route } = await paced({ budgets: [{ match: "site.test", limit: 1, window: "4s" }] });
    await page.goto("http://site.test/a");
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
    expect([await held, route.take("s")]).toEqual([expect.stringMatching(/ERR_ABORTED|closed/), []]);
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
    expect([await replaced, route.take("s")]).toEqual([expect.stringMatching(/ERR_ABORTED|interrupted/), []]);
    void page.goto("http://site.test/d").catch(() => {});
    await expect.poll(() => gate.holding()).toBe(true);
    await context!.close();
    expect(gate.holding()).toBe(false);
  });

  it("lets go what `before` waited for once, fragment or not, and never holds the guard's way back", async () => {
    let guard: NavigationGuard | undefined;
    // The guard's way back is the only navigation of its tab it exempts.
    const asked: boolean[] = [];
    const { gate, route } = await paced({ budgets: [{ match: "site.test", limit: 3, window: "1h" }] }, (p, u) => {
      asked.push(Boolean(guard?.reverting(p, "http://site.test/elsewhere")));
      return Boolean(guard?.reverting(p, u));
    });
    expect(await route.before("http://site.test/a#top", "s")).toBeUndefined();
    await page.goto("http://site.test/a#top");
    await page.goto("http://site.test/a");
    // A slot taken by another session's call is not this one's to tell.
    expect(gate.reserve("http://site.test/b", true)?.taken).toBe(true);
    expect(gate.reserve("http://site.test/c", true)?.taken).toBe(false);
    (route as unknown as { events: PaceEvent[] }).events.push({ at: 0, text: "theirs", session: "other" });
    expect(route.take("s")).toEqual([]);
    guard = await NavigationGuard.install(context!, [parseHostPattern("site.test") as HostPattern]);
    // A page's own navigation to a host the policy blocks: the guard takes the tab back.
    await page.evaluate(() => void (location.href = "http://blocked.test/"));
    await expect.poll(() => guard?.take().length).toBe(1);
    await guard.settled();
    expect([page.url(), route.take("s"), asked.at(-1)]).toEqual(["http://site.test/a", [], false]);
    expect(route.take("other").map((e) => e.text)).toEqual(["theirs"]);
  });

  it("lets go what `before` waited for once, with a `|` in its path too", async () => {
    const { route } = await paced({ budgets: [{ match: "site.test", limit: 1, window: "1h" }] });
    expect(await route.before("http://site.test/a|b", "s")).toBeUndefined();
    await page.goto("http://site.test/a|b");
    expect([page.url(), route.take("s")]).toEqual(["http://site.test/a%7Cb", []]);
  });

  it("forgets what `before` let go for a session at the end of its call, and only that session's", async () => {
    const { route } = await paced({ budgets: [{ match: "site.test", limit: 2, window: "1h" }] });
    expect([await route.before("http://site.test/p", "s"), await route.before("http://site.test/q", "t")]).toEqual([
      undefined,
      undefined,
    ]);
    route.take("s");
    await page.goto("http://site.test/q");
    await expect(page.goto("http://site.test/p")).rejects.toThrow(/ERR_ABORTED/);
    // A new tab's first navigation comes before its frame: it goes, as the page's own.
    await page.setContent('<a target="_blank" href="http://other.test/new">new</a>');
    const [tab] = await Promise.all([context!.waitForEvent("page"), page.click("a")]);
    await tab.waitForURL("http://other.test/new", { timeout: 3_000 });
  });

  it("forgets, at a session's next pre-wait, what its last one let go and was never asked for", async () => {
    const { route } = await paced({ budgets: [{ match: "site.test/a", limit: 1, window: "1h" }] });
    // A step's back to a page from the back/forward cache lets it go, and Chrome asks for nothing.
    for (const to of ["http://site.test/a", "http://site.test/b"]) expect(await route.before(to, "s")).toBeUndefined();
    await expect(page.goto("http://site.test/a")).rejects.toThrow(/ERR_ABORTED/);
  });

  it("holds a page's own fetches without the agent's gap, and stops an agent script's burst past it", async () => {
    const pace = { budgets: [{ match: "site.test/poll", limit: 1, window: "2s" }], default: { interval: "5s" } };
    const { route } = await paced(pace);
    // The page polls on its own as it loads (through eval and a script it adds itself, as sites do),
    // while the agent drives: a budget holds it, the agent's gap does not.
    const polls = `<script>const s = document.createElement("script"); s.text = "fetch('/poll').then(done)";
      const added = new Promise((d) => { window.done = d; }); document.head.append(s);
      Promise.all([eval("fetch('/poll')"), added, fetch('/free')]).then(() => { document.title = 'polled'; });</script>`;
    await context!.route("http://site.test/polls", (r) => r.fulfill({ contentType: "text/html", body: polls }));
    const loaded = () =>
      page.goto("http://site.test/polls").then(() => page.waitForFunction(() => document.title === "polled"));
    expect(await took(loaded)).toBeGreaterThanOrEqual(1_500);
    const held = /^held a request to http:\/\/site\.test\/poll \d\.\ds: budget site\.test\/poll allows 1 per 2s$/;
    expect(route.take("s").map((e) => e.text)).toEqual([expect.stringMatching(held)]);
    // The agent's script, and what it leaves for later: the second request within the gap is stopped at once.
    const burst = () =>
      Promise.allSettled([
        fetch("http://other.test/a"),
        new Promise((done) => setTimeout(() => done(fetch("http://other.test/b")), 10)),
      ]).then((all) => all.map((r) => r.status));
    expect(await page.evaluate(burst)).toEqual(["fulfilled", "rejected"]);
    const gap =
      /^PACE_LIMIT: http:\/\/other\.test\/b waits for at least 5s between the agent's requests to other\.test;/;
    expect(route.take("s").map((e) => e.error)).toEqual([expect.stringMatching(gap)]);
  });

  it("waits for Chrome's news of a request, takes none as the page's own, and drops what comes after", async () => {
    let lost = 0;
    const late = (e: { request?: { url: string } }) =>
      e.request?.url.endsWith("/lost") ? ([3_500, 3_500, 1_000][lost++] ?? 0) : 0;
    const { route } = await paced({ default: { interval: "1h" } }, undefined, late);
    const poll = "<script>window.poll = (u) => fetch(u)</script>";
    await context!.route("http://site.test/", (r) => r.fulfill({ contentType: "text/html", body: poll }));
    await page.goto("http://site.test/");
    // In the page's own world, or the agent's: whether it went or was stopped.
    const ask = (code: string) =>
      page.evaluate(`(${code}).then(() => "went", () => "stopped")`, undefined, undefined, !code.includes("window."));
    expect(await ask("fetch('/mine')")).toBe("went");
    // The page's own two, told of past the wait, go as its own; each late news drops its own, oldest first.
    const twice =
      "Promise.all([window.poll('/lost'), new Promise((r) => setTimeout(r, 50)).then(() => window.poll('/lost'))])";
    const ms = await took(() => ask(twice));
    expect([ms >= 1_500, ms < 3_000]).toEqual([true, true]); // The wait is 1.5 s; its news is kept for 3 s.
    const gaveUp = (route as unknown as { late: Map<string, unknown[]> }).late;
    await vi.waitUntil(() => !gaveUp.get("http://site.test/lost")?.length, { timeout: 5_000, interval: 20 });
    const asked = performance.now();
    expect(await ask("fetch('/lost')")).toBe("stopped");
    const [stop] = route.take("s").filter((e) => e.error);
    expect(stop!.error).toMatch(/^PACE_LIMIT: http:\/\/site\.test\/lost waits for at least 1h between the agent's/);
    expect(stop!.at - asked).toBeLessThan(500); // From when the route saw it, not when the news came.
  });

  it("pairs Chrome's news with its request while this process's clock runs behind Chrome's", async () => {
    // On Windows, Node's Date.now() runs on a coarse sample of the system clock and can be up to one
    // timer tick (15.6 ms) behind the time Chrome stamps on its news, which it samples precisely.
    const real = Date.now.bind(Date);
    let lost = 0;
    const late = (e: { request?: { url: string } }) => (e.request?.url.endsWith("/lost") && !lost++ ? 2_000 : 0);
    await paced({ default: { interval: "1h" } }, undefined, late);
    const poll = "<script>window.poll = (u) => fetch(u)</script>";
    await context!.route("http://site.test/", (r) => r.fulfill({ contentType: "text/html", body: poll }));
    await page.goto("http://site.test/");
    vi.spyOn(Date, "now").mockImplementation(() => real() - 15);
    const ask = (code: string) =>
      page.evaluate(`(${code}).then(() => "went", () => "stopped")`, undefined, undefined, !code.includes("window."));
    // The agent's first request goes; its second, told of in time, is its own and waits for the gap.
    const agent = [await ask("fetch('/mine')"), await ask("fetch('/again')")];
    // The page's own, told of past the wait: its news, when it comes, is dropped, not kept for the next.
    const own = await ask("window.poll('/lost')");
    await new Promise((r) => setTimeout(r, 1_000));
    expect([...agent, own, await ask("fetch('/lost')")]).toEqual(["went", "stopped", "went", "stopped"]);
  });

  it("takes a request Chrome never tells of as the page's own, and pairs the later ones with their own news", async () => {
    const pace = { budgets: [{ match: "site.test/pp", limit: 100, window: "1s" }], default: { interval: "1h" } };
    const { route } = await paced(pace);
    // A popup polls /pp, and fetches /once, from its first moment, before Chrome tells of its requests:
    // neither first one is ever told. Each is the popup's own and stays on the list of the late.
    const go = "const go=()=>fetch('/pp').catch(()=>window.stopped++);go();setInterval(go,300);fetch('/once')";
    const popped = `<script>window.stopped=0;${go}</script>`;
    await context!.route("http://site.test/popped", (r) => r.fulfill({ contentType: "text/html", body: popped }));
    await page.goto("http://site.test/");
    const opened = Date.now();
    const [pop] = await Promise.all([context!.waitForEvent("page"), page.evaluate(() => void window.open("/popped"))]);
    const fetches = (url: string) => pop.evaluate((u) => fetch(u).then(String, () => "stopped"), url);
    const agent: string[] = [];
    for (const at of [1_500, 2_200, 2_900, 4_000]) {
      await new Promise((r) => setTimeout(r, opened + at - Date.now()));
      agent.push(await fetches(at < 4_000 ? "/pp" : "/once"));
    }
    // The agent's are its own, inside the default's gap since the popup opened; the site's polls are never.
    const site = await pop.evaluate(
      () => (window as unknown as { stopped: number }).stopped,
      undefined,
      undefined,
      false,
    );
    expect([agent, site, route.take("s").length]).toEqual([Array(4).fill("stopped"), 0, 4]);
  });

  it("tells an agent's burst from the page's request to the same URL, however late Chrome tells of them", async () => {
    for (const late of [0, 1_000]) {
      const pace = { budgets: [{ match: "site.test/poll", limit: 1, window: "8s" }], default: { interval: "1h" } };
      const { route } = await paced(pace, undefined, () => late);
      const poll = "<script>window.poll = () => fetch('/poll').then((r) => r.status)</script>";
      await context!.route("http://site.test/", (r) => r.fulfill({ contentType: "text/html", body: poll }));
      await page.goto("http://site.test/");
      // 300 of the agent's own, then the page's own function called by its script: the first goes, the page's
      // is held for the budget (8 s: a loaded machine's slowest burst still falls within it), the rest are stopped.
      const sent = () => {
        const t0 = performance.now();
        const after = (p: Promise<unknown>) => p.then(() => performance.now() - t0).catch(() => "stopped");
        const poll = (window as unknown as { poll: () => Promise<number> }).poll;
        return Promise.all([...Array.from({ length: 300 }, () => after(fetch("/poll"))), after(poll())]);
      };
      const [first, ...rest] = await page.evaluate(sent, undefined, undefined, false);
      const pollMs = rest.pop() as number;
      const timely = [typeof first === "number", pollMs >= late + 1_500];
      expect([rest.every((r) => r === "stopped"), ...timely]).toEqual(Array(3).fill(true));
      const events = route.take("s");
      expect(events.filter((e) => /between the agent's requests/.test(e.error ?? "")).length).toBe(299);
      expect(events.filter((e) => !e.error).map((e) => e.text)).toEqual([expect.stringMatching(/^held a request to/)]);
      await context!.close();
    }
  }, 120_000);

  it("paces the agent's burst in a new tab at once, and never waits on a page Chrome cannot tell of", async () => {
    // Chrome's reports 300 ms late, as on a busy machine.
    await paced({ default: { interval: "1h" } }, undefined, () => 300);
    // A tab the agent opens and fires 300 from as soon as it loads: one goes, the rest are paced.
    const tab = await context!.newPage();
    await tab.goto("http://site.test/");
    const burst = () =>
      Promise.all(Array.from({ length: 300 }, (_, i) => fetch(`http://other.test/b${i}`).then(String, () => "x")));
    expect((await tab.evaluate(burst)).filter((r) => r !== "x").length).toBe(1);
    // A page with no CDP (not Chrome): its requests are the page's own at once, not after the wait.
    vi.spyOn(context!, "newCDPSession").mockRejectedValue(new Error("no CDP"));
    const blind = await context!.newPage();
    await blind.goto("http://third.test/");
    expect(await took(() => blind.evaluate(() => fetch("http://other.test/c")))).toBeLessThan(1_500);
  });

  it("takes what a popup asks for before it is watched as its own at once, and drops Chrome's news of it", async () => {
    // Chrome's reports 300 ms late, as on a busy machine.
    const { route } = await paced({ default: { interval: "1h" } }, undefined, () => 300);
    // A popup that asks for /a and /b `?<ms>` after it loads, and shows how long they took or that they timed out.
    const own = `<script>const t0 = performance.now(), signal = AbortSignal.timeout(2_500);
      setTimeout(() => Promise.all(["/a", "/b"].map((u) => fetch(u, { signal }))).then(() => performance.now() - t0,
        () => "timed out").then((ms) => { document.title = ms; }), Number(location.search.slice(1)))</script>`;
    await context!.route("http://site.test/popup?*", (r) => r.fulfill({ contentType: "text/html", body: own }));
    await page.goto("http://site.test/");
    const popup = async (after: number) => {
      const opens = (u: string) => void window.open(u);
      const [pop] = await Promise.all([context!.waitForEvent("page"), page.evaluate(opens, `/popup?${after}`)]);
      await pop.waitForFunction(() => document.title, undefined, { timeout: 5_000 });
      return pop;
    };
    const spy = vi.spyOn(context!, "newCDPSession");
    const open = spy.getMockImplementation()!;
    // The route's CDP session on a new page comes 800 ms late: what the popup asks for until then goes at
    // once, well within the site's own timeout.
    spy.mockImplementation((target) => new Promise((r) => setTimeout(r, 800)).then(() => open(target)));
    expect(Number(await (await popup(0)).title())).toBeLessThan(1_000);
    // Network.enable answered 2 s late: Chrome tells of what the popup asks for meanwhile (at 0.5 s), and
    // that news is dropped, not taken for the agent's next request to the URL.
    spy.mockImplementation(async (target) => {
      const cdp = await open(target);
      const [send, late] = [cdp.send.bind(cdp), (r: unknown) => new Promise((d) => setTimeout(() => d(r), 2_000))];
      cdp.send = ((m: "Network.enable", p?: never) =>
        m === "Network.enable" ? send(m).then(late) : send(m, p)) as never;
      return cdp;
    });
    const pop = await popup(500);
    const watched = (route as unknown as { watched: WeakSet<Page> }).watched;
    await vi.waitUntil(() => watched.has(pop), { timeout: 5_000, interval: 20 });
    expect(
      await pop.evaluate(() =>
        fetch("/a").then(
          () => "went",
          () => "stopped",
        ),
      ),
    ).toBe("stopped");
  });

  it("hears of a worker's and a frame's requests in other processes, and no redirect's next hop", async () => {
    const { route } = await paced({ default: { interval: "1h" } });
    const html = `<iframe src="http://other.test/frame"></iframe><script>window.poll = (u) => fetch(u);
      window.add = (u) => new Promise((d) => { const s = document.createElement("script"); s.src = u;
        s.onload = s.onerror = d; document.head.append(s); });
      window.worked = new Promise((d) => { new Worker("/w.js").onmessage = d; })</script>`;
    const body: Record<string, string> = {
      "/": html,
      "/w.js": "fetch('/fromworker').then(() => postMessage(1))",
      // A frame in a frame of another process, in a third.
      "/frame": "<iframe src='http://third.test/inner'></iframe>",
      "/inner": "<script>fetch('/early')</script>",
    };
    await context!.route(/\/(w\.js|frame|inner|redirect)?$/, (r) => {
      const path = new URL(r.request().url()).pathname;
      if (path === "/redirect") return r.fulfill({ status: 302, headers: { location: "/to" } });
      return r.fulfill({ contentType: "text/html", body: body[path] });
    });
    await page.goto("http://site.test/");
    // In the page's own world, or the agent's: whether it went or was stopped.
    const ask = (code: string, where: Page | Frame = page) =>
      where.evaluate(`(${code}).then(() => "went", () => "stopped")`, undefined, undefined, !code.includes("window."));
    expect(await took(() => ask("window.worked"))).toBeLessThan(2_000);
    const frame = page.frames().find((f) => f.url() === "http://third.test/inner")!;
    expect([await ask("fetch('/x')", frame), await ask("fetch('/x')", frame)]).toEqual(["went", "stopped"]);
    expect(await ask("fetch('/mine')")).toBe("went");
    // A redirect (answered here before the pace) goes on as the same request: its next hop is no later request's news.
    await ask("fetch('/redirect')");
    expect(await ask("fetch('/to')")).toBe("stopped");
    // A script's request, the page's, is no fetch's news.
    await ask("window.add('/same')");
    expect(await ask("fetch('/same')")).toBe("stopped");
    // News of a request the route never saw is the next one's for a while only.
    (route as unknown as { told: Map<string, unknown[]> }).told.set("http://site.test/stale", [
      { at: performance.now() - 3_001, scripted: true },
    ]);
    expect(await ask("window.poll('/stale')")).toBe("went");
    const stops = route.take("s").filter((e) => e.error);
    expect(stops.map((e) => e.error)).toEqual([
      expect.stringMatching(/^PACE_LIMIT: http:\/\/third\.test\/x waits for at least 1h between the agent's/),
      expect.stringMatching(/^PACE_LIMIT: http:\/\/site\.test\/to waits/),
      expect.stringMatching(/^PACE_LIMIT: http:\/\/site\.test\/same waits/),
    ]);
  }, 30_000);

  it("evaluates the agent's code as written under its tag, and tells its errors' places as with none", async () => {
    await paced({ default: { interval: "1s" } });
    await page.goto("http://site.test/a");
    // Functions as Playwright reads them, methods written short too.
    const short = new Function("return [() => 1, { g() { return 2; } }.g, { async h() { return 3; } }.h]")();
    expect(await Promise.all((short as (() => number)[]).map((f) => page.evaluate(f)))).toEqual([1, 2, 3]);
    // In either world, and through a handle: each runs under the tag, which `untag` takes out.
    const stacks = [
      await page.evaluate(() => new Error().stack!),
      await page.evaluate(() => new Error().stack!, undefined, undefined, false),
      await (await page.evaluateHandle(() => new Error().stack!)).jsonValue(),
      await page.$eval("title", () => new Error().stack!),
      (await page.locator("title").evaluateAll(() => new Error().stack!)) as string,
      (await (await page.waitForFunction(() => new Error().stack!)).jsonValue()) as string,
    ];
    expect(stacks.map((s) => [untag(s) !== s, untag(s).match(/<anonymous>:1:\d+\)/) !== null])).toEqual(
      Array(6).fill([true, true]),
    );
    const error = await page.evaluate("\n  null.x").catch((e: Error) => untag(e.message));
    expect(error).toMatch(/TypeError: .* at eval \((eval at evaluate \(:\d+:\d+\), )?<anonymous>:1:6\)/s);
  });
});
