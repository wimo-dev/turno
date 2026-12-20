import { readFileSync, readdirSync } from "node:fs";
import { type Server, createServer } from "node:http";
import * as os from "node:os";
import { type Browser, type Dialog, type Page, chromium } from "patchright-core";
import {
  type SettlePage,
  type SettleReport,
  SnapshotTracker,
  TELEMETRY_REQUESTS,
  compactSnapshot,
  interactiveRefs,
  readPart,
  settleAfter,
  snapshotDelta,
  tableOfContents,
} from "turno-browser/page";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SettleFrame, installAdaptiveWait, isolates, stillFor } from "../src/action-wait.js";
import { chromeEnv } from "../src/settings.js";
import type { UpstreamTab } from "../src/upstream.js";
import { applyDelta } from "./helpers/apply-delta.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Checks a wait's report against `want`, and shows the whole report when it does not match. */
function expectReport(report: SettleReport | undefined, want: Partial<SettleReport>, label?: string): void {
  expect(report, `${label ? `${label}: ` : ""}${JSON.stringify(report)}`).toMatchObject(want);
}

// A Playwright (patchright) page is a SettlePage as it is, with no cast: checked by tsc.
const settlePage = (page: Page): SettlePage => page;
void settlePage;

/**
 * `turno-browser/page`, the observation and action layer for a page a program already drives,
 * used the way such a program uses it: imported by the package's own subpath, fed Playwright's
 * snapshot, with no MCP server anywhere.
 */

const PAGE = `- banner [ref=e1]:
  - link "Home" [ref=e2] [cursor=pointer]:
    - /url: /
  - navigation "Sections" [ref=e20]:
    - list [ref=e21]:
      - listitem [ref=e22]:
        - link "Orders" [ref=e23] [cursor=pointer]:
          - /url: /orders
      - listitem [ref=e24]:
        - link "Customers" [ref=e25] [cursor=pointer]:
          - /url: /customers
      - listitem [ref=e26]:
        - link "Invoices" [ref=e27] [cursor=pointer]:
          - /url: /invoices
      - listitem [ref=e28]:
        - link "Reports" [ref=e29] [cursor=pointer]:
          - /url: /reports
- main [ref=e3]:
  - heading "Orders" [level=1] [ref=e4]
  - region "Summary" [ref=e5]:
    - generic [ref=e6]:
      - paragraph [ref=e7]: Three open orders.
  - button "Refresh" [ref=e8] [cursor=pointer]
  - heading "Archive" [level=2] [ref=e9]
  - paragraph [ref=e10]: Nothing archived.`;

describe("turno-browser/page without a browser", () => {
  it("compacts a snapshot and keeps every interactive ref", () => {
    const compact = compactSnapshot(PAGE);
    expect(compact).not.toContain("generic");
    expect(compact).not.toContain("/url");
    expect(compact).toContain('button "Refresh" [ref=e8]');
    expect(interactiveRefs(compact)).toEqual(interactiveRefs(PAGE));
    expect(interactiveRefs(PAGE)).toEqual(["e2", "e23", "e25", "e27", "e29", "e8"]);
  });

  it("reads one part by ref: a heading's part runs to the next heading of its level", () => {
    const part = readPart(PAGE, "e4")!;
    expect(part).toContain("Three open orders.");
    expect(part).toContain('heading "Archive"');
    expect(readPart(PAGE, "e9")).toBe(
      '- heading "Archive" [level=2] [ref=e9]\n- paragraph [ref=e10]: Nothing archived.',
    );
    expect(readPart(PAGE, "e99")).toBeUndefined();
  });

  it("lists the parts of a page with their refs", () => {
    const toc = tableOfContents(compactSnapshot(PAGE));
    expect(toc).toContain('heading "Orders" [level=1] [ref=e4]');
    expect(toc).toContain("main [ref=e3]");
  });

  it("diffs two compact snapshots by ref", () => {
    const after = PAGE.replace("Three open orders.", "Four open orders.");
    const delta = snapshotDelta(compactSnapshot(PAGE), compactSnapshot(after))!;
    expect(delta.text).toContain("Four open orders.");
    expect(delta.text).not.toContain("Refresh");
    expect(delta).toMatchObject({ added: 0, removed: 0 });
    expect(delta.changed).toBeGreaterThan(0);
    expect(snapshotDelta(compactSnapshot(PAGE), compactSnapshot(PAGE))).toBeUndefined();
  });

  it("tracks what the reader holds: the whole page, then its changes, then the whole page of another URL", () => {
    const tracker = new SnapshotTracker();
    const first = tracker.next("https://example.com/orders", PAGE);
    expect(first).toEqual({ kind: "whole", snapshot: compactSnapshot(PAGE) });

    expect(tracker.next("https://example.com/orders", PAGE)).toMatchObject({ kind: "unchanged" });

    const after = PAGE.replace("Three open orders.", "Four open orders.");
    const changes = tracker.next("https://example.com/orders", after);
    expect(changes.kind).toBe("changes");
    if (changes.kind !== "changes") throw new Error("unreachable");
    expect(changes.text).toContain("Four open orders.");
    expect(changes.snapshot).toBe(compactSnapshot(after));

    // Another URL: what the reader holds is stale, so the whole page again.
    expect(tracker.next("https://example.com/archive", after).kind).toBe("whole");
    // A change that is most of the page comes whole.
    expect(tracker.next("https://example.com/archive", '- main [ref=e3]:\n  - button "Retry" [ref=e40]').kind).toBe(
      "whole",
    );
    // `whole: true` forces it, and reset forgets the base.
    expect(tracker.next("https://example.com/archive", after, { whole: true }).kind).toBe("whole");
    tracker.reset();
    expect(tracker.next("https://example.com/archive", after).kind).toBe("whole");
  });
});

const reason = chromeUnavailable();

/**
 * A page whose text changes in every task, for good: a MessageChannel runs the loop, so it goes
 * on when Chrome draws no frame (an animation-frame loop stops then, and the wait calls the page
 * still) and when the page is hidden (Chrome runs a hidden page's timers once a second).
 */
const ENDLESS = `<p id="t">0</p><script>let n = 0; const c = new MessageChannel(); c.port1.onmessage = () => { document.getElementById("t").textContent = ++n; c.port2.postMessage(0); }; c.port2.postMessage(0);</script>`;

describe("settleAfter's options without a browser", () => {
  /** A page with no frames and no traffic: enough to check options before anything runs. */
  const inert = { on() {}, off() {} } as unknown as SettlePage;

  it("refuses a timing that is negative or not a number, before running the action", async () => {
    let ran = false;
    const action = async () => {
      ran = true;
    };
    for (const [key, value] of [
      ["settle", Number.NaN],
      ["settle", -1],
      ["graceMs", -1],
      ["requestCapMs", Number.NaN],
      ["navigationCapMs", -5],
      ["quietCapMs", Number.POSITIVE_INFINITY],
      ["quietFrames", 0],
      ["quietFrames", 1.5],
    ] as const)
      await expect(settleAfter(inert, action, { [key]: value })).rejects.toThrow(
        new RegExp(`settleAfter: ${key} must be`),
      );
    expect(ran).toBe(false);
  });

  it("stops reading a hidden child frame once the wait ended, when the frame first counted as silent", async () => {
    // The child frame answers nothing for 1.2 s (past FRAME_ANSWER_MS, so it counts as silent and
    // the wait ends), then says its document is hidden and keeps changing: Node would read it
    // every 16 ms until the ceiling.
    const reads = { after: 0 };
    let ended = false;
    let released!: () => void;
    const release = new Promise<void>((r) => {
      released = r;
    });
    const late = <R>(value: R) => new Promise<R>((r) => setTimeout(() => r(value), 1_200));
    const main = {
      evaluate: async (fn: { name: string }) => (fn.name === "stillFor" ? true : 1),
    };
    let changes = 0;
    const child = {
      evaluate: async (fn: { name: string }) => {
        if (fn.name === "stillFor") return late("hidden");
        if (fn.name === "stillChanges") {
          if (ended) reads.after++;
          return ++changes;
        }
        if (fn.name === "stillRelease") {
          released();
          return undefined;
        }
        return late(1);
      },
    };
    const page = {
      on() {},
      off() {},
      mainFrame: () => main,
      frames: () => [main, child],
      isClosed: () => false,
      waitForLoadState: async () => {},
    } as unknown as SettlePage;
    let report: SettleReport | undefined;
    await settleAfter(page, async () => {}, {
      settle: 3_000,
      onReport: (r) => {
        report = r;
      },
    });
    ended = true;
    expectReport(report, { outcome: "settled" });
    // The child's check comes back after the wait; its reads end at once, not at the ceiling.
    await release;
    expect(reads.after).toBe(0);
  });

  it("on a page of stock Playwright, takes no sample and checks the DOM in the page's world", async () => {
    // Stock Playwright declares `evaluate(pageFunction, arg, options)` and refuses a fourth argument.
    const calls: { name: string; args: number }[] = [];
    class StockFrame {
      async evaluate(...args: [{ name: string }, unknown?, unknown?, unknown?]) {
        calls.push({ name: args[0].name, args: args.length });
        if (args.length > 3) throw new Error("Too many arguments.");
        return args[0].name === "stillFor" ? true : -1;
      }
    }
    const main = new StockFrame();
    expect(isolates(main as unknown as SettleFrame)).toBe(false);
    const page = {
      on() {},
      off() {},
      mainFrame: () => main,
      frames: () => [main],
      isClosed: () => false,
      waitForLoadState: async () => {},
    } as unknown as SettlePage;
    let report: SettleReport | undefined;
    await settleAfter(page, async () => {}, {
      onReport: (r) => {
        report = r;
      },
    });
    expectReport(report, { outcome: "settled" });
    expect(calls.map((c) => c.name)).toEqual(["stillFor"]);
    expect(calls.every((c) => c.args <= 2)).toBe(true);
  });

  it("offers a starting list of analytics and beacon hosts to leave out", () => {
    const matches = (url: string) => TELEMETRY_REQUESTS.some((p) => p.test(url));
    for (const url of [
      "https://www.google-analytics.com/g/collect?v=2",
      "https://region1.analytics.google.com/g/collect",
      "https://www.googletagmanager.com/gtag/js?id=G-1",
      "https://stats.g.doubleclick.net/j/collect",
      "https://bam.nr-data.net/1/abc",
      "https://o1.ingest.sentry.io/api/2/envelope/",
      "https://portal.example.com/rb_bf12345abc?type=js3",
    ])
      expect(matches(url), url).toBe(true);
    for (const url of ["https://portal.example.com/api/quotes", "https://example.com/collect-payment"])
      expect(matches(url), url).toBe(false);
  });
});

describe.skipIf(reason)(`turno-browser/page on a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let home: Sandbox;
  let browser: Browser;
  beforeAll(async () => {
    home = sandbox();
    browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
  });
  afterAll(async () => {
    await browser?.close();
    home?.cleanup();
  });

  it("waits for the request an action starts and the DOM it changes, then ends", async () => {
    const page = await browser.newPage();
    await page.route("https://app.test/**", async (route) => {
      if (route.request().url().endsWith("/orders")) {
        await new Promise((r) => setTimeout(r, 400));
        await route.fulfill({ contentType: "application/json", body: '{"count":4}' });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<nav>${["Orders", "Customers", "Invoices", "Reports", "Settings", "Help"].map((s) => `<a href="/${s}">${s}</a>`).join(" ")}</nav>
          <main><h1>Orders</h1><section aria-label="Summary"><p id="n">Three open orders.</p></section><button>Refresh</button>
          <h2>Archive</h2><p>Nothing archived in the last thirty days.</p></main>
          <script>document.querySelector("button").onclick = async () => {
            const { count } = await (await fetch("/orders")).json();
            document.getElementById("n").textContent = count + " open orders.";
          };</script>`,
      });
    });
    await page.goto("https://app.test/");

    const tracker = new SnapshotTracker();
    const first = tracker.next(page.url(), await page.ariaSnapshot({ mode: "ai" }));
    expect(first.kind).toBe("whole");
    const ref = /button "Refresh" \[ref=(e\d+)\]/.exec(first.snapshot)?.[1];
    expect(ref).toBeDefined();

    const started = performance.now();
    await settleAfter(page, () => page.locator(`aria-ref=${ref}`).click());
    const took = performance.now() - started;
    // The wait covered the 400 ms request and the DOM change its answer made.
    expect(await page.textContent("#n")).toBe("4 open orders.");
    expect(took).toBeGreaterThanOrEqual(400);

    const view = tracker.next(page.url(), await page.ariaSnapshot({ mode: "ai" }));
    expect(view.kind).toBe("changes");
    if (view.kind === "changes") expect(view.text).toContain("4 open orders.");
    await page.close();
  });

  /**
   * A page whose text changes in every animation frame, for good (a clock, a ticker, a counter).
   * Before, the wait never saw it still and ran to its ceiling: 6 s after a click that sends a
   * request, 11 s after a navigation.
   */
  const BUSY = `<p id="t">0</p><script>let n = 0; (function f() { document.getElementById("t").textContent = ++n; requestAnimationFrame(f); })();</script>`;
  /** Runs `step(i)` in every frame for `ms` after the click, then `last()`: the action's own work. */
  const forFrames = (step: string, last: string, ms = 300) =>
    `const end = performance.now() + ${ms}; let i = 0; (function g() { if (performance.now() < end) { ${step}; requestAnimationFrame(g); } else { ${last}; } })()`;
  /** The busy pages' site: `/api` answers at once. */
  const busySite = async (page: Page, pages: Record<string, string>) => {
    await page.route("https://app.test/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api") return route.fulfill({ contentType: "application/json", body: "{}" });
      await route.fulfill({ contentType: "text/html", body: pages[path] ?? "" });
    });
  };

  /**
   * Diagnostic only: the gaps between the page's animation frames over `ms`, measured in its main
   * world so the utility world is not made earlier than the test would make it.
   */
  const frameGaps = (page: Page, ms = 2_000) =>
    page.evaluate(
      (ms) =>
        new Promise((resolve) => {
          const gaps: number[] = [];
          let last = -1;
          let end = 0;
          const f = () => {
            const now = performance.now();
            if (last < 0) end = now + ms;
            else gaps.push(now - last);
            last = now;
            if (now < end) return void requestAnimationFrame(f);
            const s = [...gaps].sort((a, b) => a - b);
            const at = (q: number) => Math.round((s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? -1) * 10) / 10;
            resolve({
              count: s.length,
              min: at(0),
              p50: at(0.5),
              p90: at(0.9),
              max: at(1),
              over50: s.filter((g) => g > 50).length,
              over100: s.filter((g) => g > 100).length,
              visibility: document.visibilityState,
            });
          };
          requestAnimationFrame(f);
        }),
      ms,
      undefined,
      false,
    );
  /** Diagnostic only: prints each frame's per-tick records of the settle checks as `DIAG <json>`. */
  const dumpDiag = async (page: Page, label: string) => {
    for (const frame of page.frames()) {
      const ticks = await frame
        .evaluate(
          () => (globalThis as unknown as { __turnoDiag?: unknown[] }).__turnoDiag ?? null,
          undefined,
          undefined,
          true,
        )
        .catch((e: unknown) => String(e));
      console.log(`DIAG ${label} ${JSON.stringify({ url: frame.url(), ticks })}`);
    }
  };
  /** Diagnostic only: count, min, p50, p90, max and the gaps over 50 and 100 ms, in ms. */
  const gapStats = (gaps: number[]) => {
    const s = [...gaps].sort((a, b) => a - b);
    const at = (q: number) => Math.round((s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? -1) * 10) / 10;
    return {
      count: s.length,
      min: at(0),
      p50: at(0.5),
      p90: at(0.9),
      max: at(1),
      over50: s.filter((g) => g > 50).length,
      over100: s.filter((g) => g > 100).length,
    };
  };
  /**
   * Diagnostic only: records the page's animation-frame gaps in its main world from now until the
   * returned function is called, which prints them (`WAITGAPS <label>`) with the machine's load
   * and this process's CPU time over the wait (`LOAD <label>`). A navigation's new document gets
   * a recorder of its own once its DOM is loaded; the old one leaves its gaps in sessionStorage.
   */
  const watchWait = async (page: Page, label: string) => {
    const start = () =>
      page
        .evaluate(
          () => {
            const w = globalThis as unknown as { __diagWait?: { since: number; gaps: number[]; stop: boolean } };
            if (w.__diagWait) return;
            const rec = { since: performance.now(), gaps: [] as number[], stop: false };
            w.__diagWait = rec;
            let last = -1;
            const f = () => {
              if (rec.stop) return;
              const now = performance.now();
              if (last >= 0) rec.gaps.push(now - last);
              last = now;
              requestAnimationFrame(f);
            };
            requestAnimationFrame(f);
            addEventListener("pagehide", () => {
              try {
                sessionStorage.setItem(
                  "__diagWaitPrev",
                  JSON.stringify({ url: location.href, since: rec.since, gaps: rec.gaps }),
                );
              } catch {}
            });
          },
          undefined,
          undefined,
          false,
        )
        .catch(() => {});
    const onLoad = () => void start();
    page.on("domcontentloaded", onLoad);
    await start();
    const cpu = process.cpuUsage();
    const t0 = performance.now();
    return async () => {
      page.off("domcontentloaded", onLoad);
      const wallMs = performance.now() - t0;
      const used = process.cpuUsage(cpu);
      let procLoadavg: string | null = null;
      if (process.platform === "linux")
        try {
          procLoadavg = readFileSync("/proc/loadavg", "utf8").trim();
        } catch {}
      console.log(
        `LOAD ${label} ${JSON.stringify({
          platform: process.platform,
          cpus: os.cpus().length,
          procLoadavg,
          loadavg: os.loadavg().map((l) => Math.round(l * 100) / 100),
          wallMs: Math.round(wallMs),
          processCpuMs: { user: Math.round(used.user / 1000), system: Math.round(used.system / 1000) },
          processCpuPct: Math.round(((used.user + used.system) / 1000 / wallMs) * 100),
        })}`,
      );
      type Segment = { url: string; since: number | null; gaps: number[] | null };
      const seen = await page
        .evaluate(
          () => {
            const w = globalThis as unknown as { __diagWait?: { since: number; gaps: number[]; stop: boolean } };
            const rec = w.__diagWait;
            if (rec) rec.stop = true;
            let prev: string | null = null;
            try {
              prev = sessionStorage.getItem("__diagWaitPrev");
              sessionStorage.removeItem("__diagWaitPrev");
            } catch {}
            return { url: location.href, since: rec?.since ?? null, gaps: rec?.gaps ?? null, prev };
          },
          undefined,
          undefined,
          false,
        )
        .catch((e: unknown) => String(e));
      if (typeof seen === "string") return console.log(`WAITGAPS ${label} ${JSON.stringify({ error: seen })}`);
      const segments: Segment[] = [
        ...(seen.prev ? [JSON.parse(seen.prev) as Segment] : []),
        { url: seen.url, since: seen.since, gaps: seen.gaps },
      ];
      console.log(
        `WAITGAPS ${label} ${JSON.stringify({
          all: gapStats(segments.flatMap((g) => g.gaps ?? [])),
          segments: segments.map((g) => ({
            url: g.url,
            startedAt: g.since === null ? null : Math.round(g.since),
            ...gapStats(g.gaps ?? []),
          })),
        })}`,
      );
    };
  };
  /** `page` as the wait sees it when each request event reaches it `ms` late, as on a busy machine. */
  const hearsRequestsLate = (page: Page, ms: number): Page => {
    const heard = new Map<(...a: never[]) => unknown, (...a: never[]) => unknown>();
    return new Proxy(page, {
      get(target, key) {
        if (key === "on" || key === "off")
          return (event: string, listener: (...a: never[]) => unknown) => {
            if (event !== "request")
              return (target[key] as (e: string, l: unknown) => unknown).call(target, event, listener);
            if (key === "off") return target.off("request", (heard.get(listener) ?? listener) as never);
            const later = (...a: never[]) => void setTimeout(() => listener(...a), ms);
            heard.set(listener, later);
            return target.on("request", later as never);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  it("ends a click on a page that changes every frame as soon as the click's own request and DOM change are done", async () => {
    const page = await browser.newPage();
    await busySite(page, {
      "/": `<button onclick="fetch('/api').then(() => { document.getElementById('o').textContent = 'done'; })">Go</button><p id="o"></p>${BUSY}`,
    });
    await page.goto("https://app.test/");
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { onReport: (r) => reports.push(r) });
    expect(await page.textContent("#o")).toBe("done");
    expectReport(reports[0], { outcome: "settled", requests: 1 });
    expect(reports[0]!.ms).toBeLessThan(1_500);
    await page.close();
  });

  it("ends a click that keeps the page changing for good about 500 ms after its request, when it hears that request late", {
    timeout: 60_000,
  }, async () => {
    const page = await browser.newPage();
    await busySite(page, {
      "/": `<button onclick="const t = document.getElementById('t'); (function f() { t.textContent = String(Number(t.textContent) + 1); requestAnimationFrame(f); })(); fetch('/api')">Go</button><p id="t">0</p>`,
    });
    await page.goto("https://app.test/");
    console.log(`GAPS first row2 ${JSON.stringify(await frameGaps(page))}`);
    const reports: SettleReport[] = [];
    const waitEnd = await watchWait(page, "row2");
    await settleAfter(hearsRequestsLate(page, 60), () => page.click("button"), { onReport: (r) => reports.push(r) });
    console.log(`REPORT row2 ${JSON.stringify(reports[0])}`);
    await waitEnd();
    await dumpDiag(page, "row2");
    console.log(`GAPS after row2 ${JSON.stringify(await frameGaps(page))}`);
    // The page never stops: after the first check, it gets 500 ms once the request is done, not
    // the 6 s the request brought.
    expectReport(reports[0], { outcome: "unsettled", cause: "dom", requests: 1, ceilingMs: 6_000 });
    expect(reports[0]!.ms, JSON.stringify(reports[0])).toBeGreaterThanOrEqual(900);
    expect(reports[0]!.ms, JSON.stringify(reports[0])).toBeLessThan(3_000);
    await page.close();
  });

  it("follows a link to a page that changes every frame without waiting for the cap", { timeout: 60_000 }, async () => {
    const page = await browser.newPage();
    await busySite(page, { "/": `<a href="/busy">Go</a>`, "/busy": BUSY });
    await page.goto("https://app.test/");
    console.log(`GAPS first row1 ${JSON.stringify(await frameGaps(page))}`);
    const reports: SettleReport[] = [];
    const waitEnd = await watchWait(page, "row1");
    await settleAfter(page, () => page.click("a"), { onReport: (r) => reports.push(r) });
    console.log(`REPORT row1 ${JSON.stringify(reports[0])}`);
    await waitEnd();
    await dumpDiag(page, "row1");
    console.log(`GAPS busy row1 ${JSON.stringify(await frameGaps(page))}`);
    expect(page.url()).toBe("https://app.test/busy");
    // Settled, not cut at the ceiling of 11 s; the new page's text counts for its first frames,
    // so this takes a few more than on a still page (about 0.2 s on a laptop).
    expectReport(reports[0], { outcome: "settled", navigated: true });
    expect(reports[0]!.ms).toBeLessThan(5_000);
    await page.close();
  });

  it("still waits for a change the action made to a node that was already animating", async () => {
    const page = await browser.newPage();
    // For 300 ms after the click, a new attribute of the animated node changes in every frame.
    const go = forFrames("t.dataset.step = ++i", "t.dataset.state = 'done'");
    await busySite(page, {
      "/": `<button onclick="const t = document.getElementById('t'); ${go}">Go</button>${BUSY}`,
    });
    await page.goto("https://app.test/");
    // The utility world is made on its first script: made now, the sample starts in time.
    await page.evaluate(() => 0);
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { settle: 3_000, onReport: (r) => reports.push(r) });
    expect(await page.getAttribute("#t", "data-state")).toBe("done");
    // Settled: the page's own text left out, and not cut at the 3 s ceiling.
    expectReport(reports[0], { outcome: "settled" });
    await page.close();
  });

  it("still waits for nodes the action adds while the page rotates its animated nodes", async () => {
    const page = await browser.newPage();
    // The page swaps the list's spinning item for a new one in every frame (a remove and an add);
    // for 300 ms after the click, the action adds an item to the same list in every frame.
    const rotate = `<ul id="r"><li class="spin">0</li></ul><script>let n = 0; const r = document.getElementById("r"); (function f() { r.querySelector(".spin").remove(); const li = document.createElement("li"); li.className = "spin"; li.textContent = ++n; r.append(li); requestAnimationFrame(f); })();</script>`;
    // The count stays out of the page: an attribute set in every frame would be a change of its
    // own for the wait to follow, and the test would pass without the added nodes.
    const go = forFrames(
      "const li = document.createElement('li'); li.className = 'added'; r.append(li); window.added = ++i",
      "r.dataset.state = 'done'",
    );
    await busySite(page, {
      "/": `<button onclick="const r = document.getElementById('r'); ${go}">Go</button>${rotate}`,
    });
    await page.goto("https://app.test/");
    // The utility world is made on its first script: made now, the sample starts in time.
    await page.evaluate(() => 0);
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { settle: 3_000, onReport: (r) => reports.push(r) });
    expect(await page.getAttribute("#r", "data-state")).toBe("done");
    const added = await page.evaluate(
      () => (window as unknown as { added: number }).added,
      undefined,
      undefined,
      false,
    );
    expect(await page.locator("#r .added").count()).toBe(added);
    expectReport(reports[0], { outcome: "settled" });
    await page.close();
  });

  /** A process by its pid and start time (`/proc/<pid>/stat`), so a pid used again is not taken for it. */
  interface Proc {
    pid: number;
    parent: number;
    started: string;
  }
  const procOf = (pid: number): Proc | undefined => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return { pid, parent: Number(fields[1]), started: fields[19]! };
    } catch {
      return undefined;
    }
  };
  const children = (parent: number): Proc[] =>
    readdirSync("/proc")
      .filter((d) => /^\d+$/.test(d))
      .flatMap((d) => procOf(Number(d)) ?? [])
      .filter((p) => p.parent === parent);
  /** A process's arguments; one Chrome started from its zygote lists them in one string, apart by spaces. */
  const argv = (pid: number): string[] => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/);
    } catch {
      return [];
    }
  };
  /**
   * Sends `signal` to `gpu` only if it is still that process, checked right before. Node has no
   * pidfd: this keeps the window in which the pid could name another process to the time between
   * the check and the signal, in one synchronous step.
   */
  const signalGpu = (gpu: Proc, signal: "SIGSTOP" | "SIGCONT"): void => {
    const now = procOf(gpu.pid);
    if (!now || now.started !== gpu.started || now.parent !== gpu.parent) throw new Error("the GPU process went away");
    process.kill(gpu.pid, signal);
  };

  it.skipIf(process.platform !== "linux")(
    "waits for an action's frames when the page draws none for a while, and ends past 300 ms of none",
    async () => {
      // A Chrome of this test's own, so the GPU process paused is its: the one child of this
      // process that appeared as it started, and the process launched as `--type=gpu-process` under
      // it (Chrome starts it from its zygote, a child of the browser process).
      const before = new Set(children(process.pid).map((p) => p.pid));
      const own = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
      let gpu: Proc | undefined;
      let stopped = false;
      let resumeTimer: NodeJS.Timeout | undefined;
      try {
        const started = children(process.pid).filter((p) => !before.has(p.pid));
        expect(started, "the Chrome this test started").toHaveLength(1);
        const page = await own.newPage();
        const go = forFrames("t.dataset.step = ++i", "t.dataset.state = 'done'", 600);
        await busySite(page, {
          "/": `<button id="go" onclick="const t = document.getElementById('t'); ${go}">Go</button><p id="t"></p><button id="idle">Idle</button>
            <script>window.frames_ = 0; (function f() { frames_++; requestAnimationFrame(f); })();</script>`,
        });
        await page.goto("https://app.test/");
        const gpuOf = () =>
          children(started[0]!.pid)
            .flatMap((p) => [p, ...children(p.pid)])
            .filter((p) => argv(p.pid).includes("--type=gpu-process"));
        await expect
          .poll(() => {
            const found = gpuOf();
            if (found.length === 1) gpu = found[0];
            return found.length;
          })
          .toBe(1);
        const stop = () => {
          signalGpu(gpu!, "SIGSTOP");
          stopped = true;
        };
        const resume = () => {
          signalGpu(gpu!, "SIGCONT");
          stopped = false;
        };
        const state = () => page.getAttribute("#t", "data-state");
        // The action draws for 600 ms. Once it is under way, 150 ms with no frame: two 50 ms ticks
        // pass without one. The pause starts after the click and ends before the action does.
        const reports: SettleReport[] = [];
        let resumed: Promise<string | null> | undefined;
        let atStop: string | null = "unread";
        await settleAfter(
          page,
          async () => {
            await page.click("#go");
            atStop = await state();
            stop();
            resumed = new Promise((r) => {
              resumeTimer = setTimeout(r, 150);
            }).then(() => (resume(), state()));
            // Read where it is awaited; this only keeps a failure after an early end from going unhandled.
            resumed.catch(() => {});
          },
          { settle: 3_000, onReport: (r) => reports.push(r) },
        );
        const atReturn = await state();
        expect([atStop, await resumed]).toEqual([null, null]);
        expectReport(reports[0], { outcome: "settled" });
        expect(atReturn).toBe("done");
        // A page that draws nothing for long: the wait ends past 300 ms of no frame, not before
        // and not at its ceiling.
        const idle: SettleReport[] = [];
        let framesAtStop = 0;
        let stoppedAt = 0;
        await settleAfter(
          page,
          async () => {
            await page.click("#idle");
            framesAtStop = await page.evaluate(() => (window as unknown as { frames_: number }).frames_);
            stop();
            stoppedAt = performance.now();
          },
          { settle: 3_000, onReport: (r) => idle.push(r) },
        );
        const waited = performance.now() - stoppedAt;
        // No frame was drawn while the wait ran.
        expect(await page.evaluate(() => (window as unknown as { frames_: number }).frames_)).toBe(framesAtStop);
        resume();
        expectReport(idle[0], { outcome: "settled" });
        expect(waited).toBeGreaterThanOrEqual(280);
        expect(waited).toBeLessThan(1_000);
      } finally {
        clearTimeout(resumeTimer);
        try {
          if (gpu && stopped) signalGpu(gpu, "SIGCONT");
        } finally {
          await own.close();
        }
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "looks again once the click's request is done when the wait hears it after its DOM check began",
    async () => {
      const GO = `const o = document.getElementById('o'); let out = true; (function g() { if (out) { o.dataset.n = String(Number(o.dataset.n ?? 0) + 1); requestAnimationFrame(g); } })(); fetch('/api').then(() => { out = false; o.textContent = 'done'; })`;
      const before = new Set(children(process.pid).map((p) => p.pid));
      const own = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
      let gpu: Proc | undefined;
      let stopped = false;
      const timers: NodeJS.Timeout[] = [];
      try {
        const started = children(process.pid).filter((p) => !before.has(p.pid));
        expect(started, "the Chrome this test started").toHaveLength(1);
        const page = await own.newPage();
        // The click shows its progress in every frame while its request is out, and the request's
        // answer, 300 ms after it starts, ends that and changes the text.
        await page.route("https://app.test/**", async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/api") {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return route.fulfill({ contentType: "application/json", body: "{}" });
          }
          await route.fulfill({
            contentType: "text/html",
            body: `<button onclick="${GO}">Go</button><p id="o"></p>`,
          });
        });
        await page.goto("https://app.test/");
        const gpuOf = () =>
          children(started[0]!.pid)
            .flatMap((p) => [p, ...children(p.pid)])
            .filter((p) => argv(p.pid).includes("--type=gpu-process"));
        await expect
          .poll(() => {
            const found = gpuOf();
            if (found.length === 1) gpu = found[0];
            return found.length;
          })
          .toBe(1);
        const stop = () => {
          signalGpu(gpu!, "SIGSTOP");
          stopped = true;
        };
        const resume = () => {
          signalGpu(gpu!, "SIGCONT");
          stopped = false;
        };
        const at = (ms: number, step: () => void) => timers.push(setTimeout(step, ms));
        // The wait hears the click's request 60 ms late, as a busy machine can: its DOM check has
        // begun by then, while the action had no request yet.
        const late = hearsRequestsLate(page, 60);
        // No frame is drawn from the click on but between 255 and 275 ms, just before the answer;
        // the next ones are held back until 900 ms.
        const reports: SettleReport[] = [];
        await settleAfter(
          late,
          async () => {
            await page.click("button");
            stop();
            at(255, resume);
            at(275, stop);
            at(900, resume);
          },
          { onReport: (r) => reports.push(r) },
        );
        expect(await page.textContent("#o")).toBe("done");
        expectReport(reports[0], { outcome: "settled", requests: 1 });
        // Not at the ceiling the request brought (6 s).
        expect(reports[0]!.ms, JSON.stringify(reports[0])).toBeLessThan(3_000);
      } finally {
        for (const t of timers) clearTimeout(t);
        try {
          if (gpu && stopped) signalGpu(gpu, "SIGCONT");
        } finally {
          await own.close();
        }
      }
    },
  );

  /**
   * Runs `fn` on a page of a Chrome of the test's own whose frames come about every `everyMs`: its
   * GPU process stopped for all but 6 ms of each period, from before `fn` until it returns. A
   * failure of `fn` says how far apart the GPU process was resumed (not the page's frames) and what
   * the page's counter `#t` reads; a signal that failed is thrown once the GPU process runs again
   * and the browser is closed, with `fn`'s failure when both failed.
   */
  const withFramesEvery = async (
    everyMs: number,
    pages: Record<string, string>,
    fn: (page: Page) => Promise<void>,
  ): Promise<void> => {
    const before = new Set(children(process.pid).map((p) => p.pid));
    const own = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
    let gpu: Proc | undefined;
    let stopped = false;
    let cycling = false;
    let cycle: Promise<void> | undefined;
    let cycleError: unknown;
    let fnError: unknown;
    /** When the GPU process was let run, each time. */
    const resumes: number[] = [];
    try {
      const started = children(process.pid).filter((p) => !before.has(p.pid));
      expect(started, "the Chrome this test started").toHaveLength(1);
      const page = await own.newPage();
      await busySite(page, pages);
      await page.goto("https://app.test/");
      await expect
        .poll(() => {
          const found = children(started[0]!.pid)
            .flatMap((p) => [p, ...children(p.pid)])
            .filter((p) => argv(p.pid).includes("--type=gpu-process"));
          if (found.length === 1) gpu = found[0];
          return found.length;
        })
        .toBe(1);
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      cycling = true;
      cycle = (async () => {
        while (cycling) {
          signalGpu(gpu!, "SIGSTOP");
          stopped = true;
          await pause(everyMs - 6);
          signalGpu(gpu!, "SIGCONT");
          stopped = false;
          resumes.push(performance.now());
          await pause(6);
        }
      })().catch((error) => {
        cycleError = error;
      });
      // The page draws slowly from before the action, as on a slow machine.
      await pause(400);
      try {
        await fn(page);
      } catch (error) {
        const gaps = resumes.slice(1).map((at, i) => Math.round(at - resumes[i]!));
        const sorted = [...gaps].sort((a, b) => a - b);
        const counter = await page
          .evaluate(() => document.getElementById("t")?.textContent ?? "no #t", undefined, undefined, false)
          .catch((e: unknown) => `unread (${String(e).split("\n")[0]})`);
        const said = gaps.length
          ? `${gaps.length + 1} times, ${sorted[0]} to ${sorted.at(-1)} ms apart, median ${sorted[Math.floor(sorted.length / 2)]} ms`
          : `${resumes.length} times`;
        fnError = new Error(`${(error as Error).message}\n(the GPU process was resumed ${said}; #t reads ${counter})`, {
          cause: error,
        });
      }
    } finally {
      cycling = false;
      await cycle;
      try {
        if (gpu && stopped) signalGpu(gpu, "SIGCONT");
      } finally {
        await own.close();
      }
    }
    if (fnError && cycleError)
      throw new AggregateError([fnError, cycleError], "the test failed, and so did a signal to the GPU process");
    if (fnError) throw fnError;
    if (cycleError) throw cycleError;
  };

  it.skipIf(process.platform !== "linux")(
    "follows a link to a page that changes in every frame it draws, 150 ms apart, without waiting for the cap",
    async () => {
      await withFramesEvery(150, { "/": `<a href="/busy">Go</a>`, "/busy": BUSY }, async (page) => {
        const reports: SettleReport[] = [];
        await settleAfter(page, () => page.click("a"), { onReport: (r) => reports.push(r) });
        expect(page.url()).toBe("https://app.test/busy");
        // Settled, not cut at the ceiling of 11 s.
        expectReport(reports[0], { outcome: "settled", navigated: true });
        expect(reports[0]!.ms, JSON.stringify(reports[0])).toBeLessThan(5_000);
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "ends a click whose request's answer opens a page that changes in every frame it draws, 150 ms apart, without waiting for the cap",
    async () => {
      const pages = {
        "/": `<button onclick="fetch('/api').then((r) => r.json()).then(() => { location.href = '/busy'; })">Go</button>`,
        "/busy": BUSY,
      };
      await withFramesEvery(150, pages, async (page) => {
        const reports: SettleReport[] = [];
        await settleAfter(page, () => page.click("button"), { onReport: (r) => reports.push(r) });
        expect(page.url()).toBe("https://app.test/busy");
        expectReport(reports[0], { outcome: "settled", navigated: true });
        expect(reports[0]!.ms, JSON.stringify(reports[0])).toBeLessThan(5_000);
      });
    },
  );

  it("counts a text set twice, 500 ms apart with one frame between, in a new document", async () => {
    const page = await browser.newPage();
    await page.setContent(`<p id="t">0</p>`);
    type Timer = { at: number; fn: () => void };
    type Clock = { now: number; id: number; timers: Map<number, Timer>; frames: FrameRequestCallback[] };
    const inMain = <A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R> =>
      page.evaluate(fn as (arg: unknown) => R | Promise<R>, arg, undefined, false);
    // A clock the test moves by hand, in the main world, where the check runs here: frames come
    // only when the test draws one, and the check's 50 ms ticks fall between them.
    await inMain(() => {
      const c: Clock = { now: 0, id: 0, timers: new Map(), frames: [] };
      Object.assign(window, {
        clock: c,
        setTimeout: (fn: () => void, ms = 0) => {
          c.timers.set(++c.id, { at: c.now + ms, fn });
          return c.id;
        },
        clearTimeout: (id: number) => c.timers.delete(id),
        requestAnimationFrame: (fn: FrameRequestCallback) => {
          c.frames.push(fn);
          return ++c.id;
        },
      });
      Object.defineProperty(performance, "now", { value: () => c.now });
    }, undefined);
    // The check's tick runs from a message it posts: let it run before the next step.
    const settle = () =>
      inMain(
        () =>
          new Promise<void>((done) => {
            const m = new MessageChannel();
            m.port1.onmessage = () => done();
            m.port2.postMessage(0);
          }),
        undefined,
      );
    const write = (text: string) =>
      inMain((t) => {
        document.getElementById("t")!.textContent = t;
      }, text);
    const frame = async (at: number) => {
      await inMain((at) => {
        const c = (window as unknown as { clock: Clock }).clock;
        c.now = at;
        for (const f of c.frames.splice(0)) f(at);
      }, at);
      await settle();
    };
    /** Runs the check's timers due by `to`, one at a time, then sets the clock to `to`. */
    const until = async (to: number) => {
      while (
        await inMain((to) => {
          const c = (window as unknown as { clock: Clock }).clock;
          const next = [...c.timers].sort((a, b) => a[1].at - b[1].at)[0];
          if (!next || next[1].at > to) {
            c.now = to;
            return false;
          }
          c.timers.delete(next[0]);
          c.now = next[1].at;
          next[1].fn();
          return true;
        }, to)
      )
        await settle();
    };
    // The check's result once it has one; an error it throws fails the test at the next look.
    let ended: { still: boolean | "hidden" } | undefined;
    let failed: unknown;
    void inMain(stillFor, { frames: 2, maxMs: 10_000, id: 1, sample: { id: 7, trusted: true } }).then(
      (still) => {
        ended = { still };
      },
      (error: unknown) => {
        failed = error;
      },
    );
    const result = () => {
      if (failed) throw failed;
      return ended;
    };
    try {
      await settle();
      // The text changes at 0 ms, a frame with no change comes at 250, the text changes at 500.
      await write("1");
      await frame(0);
      await until(249);
      await frame(250);
      await until(499);
      await write("2");
      await frame(500);
      await until(749);
      // Two changes of one part are no animation: the check still waits, for the change at 750.
      expect(result(), "the check ended before the text's last change").toBeUndefined();
      await write("final");
      await frame(750);
      expect(result(), "the check ended at the text's last change").toBeUndefined();
      // Two frames with no change: the check ends, still.
      await until(999);
      await frame(1000);
      await until(1249);
      await frame(1250);
      await expect.poll(result, { timeout: 5_000 }).toEqual({ still: true });
    } finally {
      await page.close();
    }
  });

  it("waits for a page the action navigates to that changes its text for a while, then stops", async () => {
    const page = await browser.newPage();
    // The new page counts up in every frame for 400 ms as it loads, then says it is done.
    const count = `<p id="t">0</p><script>const t = document.getElementById("t"); const end = performance.now() + 400; let n = 0; (function f() { if (performance.now() < end) { t.textContent = ++n; requestAnimationFrame(f); } else document.body.dataset.state = "done"; })();</script>`;
    await busySite(page, { "/": `<a href="/count">Go</a>`, "/count": count });
    await page.goto("https://app.test/");
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("a"), { onReport: (r) => reports.push(r) });
    expect(page.url()).toBe("https://app.test/count");
    expect(await page.getAttribute("body", "data-state")).toBe("done");
    expectReport(reports[0], { outcome: "settled", navigated: true });
    await page.close();
  });

  it("leaves out a change an action started for good once the next action is done with it", async () => {
    const page = await browser.newPage();
    // `#start` makes the page's text change in every frame for good; `#other` does nothing.
    await busySite(page, {
      "/": `<p id="t">0</p><button id="start" onclick="let n = 0; const t = document.getElementById('t'); (function f() { t.textContent = ++n; requestAnimationFrame(f); })()">Start</button><button id="other">Other</button>`,
    });
    await page.goto("https://app.test/");
    await page.evaluate(() => 0);
    await settleAfter(page, () => page.click("#start"), { settle: 2_000 });
    // The next action still counts the text as the action before it changed it.
    await settleAfter(page, () => page.click("#other"), { settle: 2_000 });
    // The one after leaves it out, as the page's own.
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("#other"), { settle: 2_000, onReport: (r) => reports.push(r) });
    expectReport(reports[0], { outcome: "settled" });
    expect(reports[0]!.ms).toBeLessThan(1_000);
    await page.close();
  });

  it("still waits for a part the action changes again after the one before it had changed it", async () => {
    // Each click changes the text in every task for 900 ms from when the page gets it, with the
    // loop of ENDLESS. The page keeps when it got each click (`clicks`), one entry per click.
    const site = {
      "/": `<p id="t">0</p><script>
        window.clicks = [];
        function go() { const at = performance.now(); clicks.push(at); let n = 0; const end = at + 900; const c = new MessageChannel(); c.port1.onmessage = () => { document.getElementById('t').textContent = ++n; if (performance.now() < end) c.port2.postMessage(0); }; c.port2.postMessage(0); }
      </script><button onclick="go()">Go</button>`,
    };
    /** On the wall clock: when the page got each click. */
    const clicks = (page: Page) =>
      page.evaluate(
        () => (window as unknown as { clicks: number[] }).clicks.map((t) => performance.timeOrigin + t),
        undefined,
        undefined,
        false,
      );
    // The round proves its point only when A waited its loop out and B was cut at its ceiling. A
    // starved runner can break either (the page runs a click's handler after the wait ended): such
    // a round runs again on a fresh page.
    let last = "";
    for (let round = 1; round <= 3; round++) {
      const page = await browser.newPage();
      await busySite(page, site);
      await page.goto("https://app.test/");
      await page.evaluate(() => 0);
      const a: SettleReport[] = [];
      await settleAfter(page, () => page.click("button"), { quietCapMs: 3_000, onReport: (r) => a.push(r) });
      const aReturned = Date.now();
      const b: SettleReport[] = [];
      await settleAfter(page, () => page.click("button"), { onReport: (r) => b.push(r) });
      const aWaited = aReturned - ((await clicks(page))[0] ?? Number.NaN);
      if (a[0]?.outcome !== "settled" || !(aWaited >= 900) || b[0]?.outcome !== "unsettled" || b[0].ceilingMs !== 500) {
        last = `A ended ${Math.round(aWaited)} ms after its click, ${JSON.stringify(a[0])}; B ${JSON.stringify(b[0])}`;
        await page.close();
        continue;
      }
      // Without a trusted sample C's check runs in "all" mode and still waits: the round proves less, never passes wrongly.
      const reports: SettleReport[] = [];
      await settleAfter(page, () => page.click("button"), { quietCapMs: 3_000, onReport: (r) => reports.push(r) });
      const cReturned = Date.now();
      const cClicked = (await clicks(page))[2] ?? Number.NaN;
      await page.close();
      // B changed the text fresh, so C still counts it as an action's, and waits for its own loop.
      expectReport(reports[0], { outcome: "settled" });
      expect(cReturned - cClicked).toBeGreaterThanOrEqual(800);
      return;
    }
    throw new Error(`in 3 rounds the page never got A waited out and B cut at its ceiling (last: ${last})`);
  });

  it("still waits for a part the action changes again after one whose checks counted every change had changed it", async () => {
    const page = await browser.newPage();
    // `go(ms)` changes the text in every task for `ms` from its call, with the loop of ENDLESS
    // (`startedAt` holds when). The button runs it for 900 ms.
    await busySite(page, {
      "/": `<p id="t">0</p><button onclick="go(900)">Go</button><script>function go(ms) { const at = performance.now(); window.startedAt = at; let n = 0; const c = new MessageChannel(); c.port1.onmessage = () => { document.getElementById('t').textContent = ++n; if (performance.now() < at + ms) c.port2.postMessage(0); }; c.port2.postMessage(0); }</script>`,
    });
    await page.goto("https://app.test/");
    await page.evaluate(() => 0);
    const inPage = <R>(fn: () => R) => page.evaluate(fn, undefined, undefined, false);
    // A calls the page's script with no input event: its sample does not count, so its checks
    // count every change. Cut at its ceiling, it leaves its loop running into B's sample.
    const first: SettleReport[] = [];
    await settleAfter(page, () => inPage(() => (window as unknown as { go(ms: number): void }).go(1_500)), {
      onReport: (r) => first.push(r),
    });
    expectReport(first[0], { outcome: "unsettled", cause: "dom" });
    // B changes the same text: A changed it, so B still counts it as an action's, and waits.
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { quietCapMs: 3_000, onReport: (r) => reports.push(r) });
    const returnedAt = Date.now();
    const clickedAt = await inPage(
      () => performance.timeOrigin + (window as unknown as { startedAt: number }).startedAt,
    );
    expectReport(reports[0], { outcome: "settled" });
    expect(returnedAt - clickedAt).toBeGreaterThanOrEqual(800);
    await page.close();
  });

  it("follows a link to a page that changes in every other frame without waiting for the cap", async () => {
    const page = await browser.newPage();
    // A 30 fps animation on a 60 fps page: its text changes in one frame and not the next.
    const half = `<p id="t">0</p><script>let n = 0, k = 0; (function f() { if (k++ % 2) document.getElementById("t").textContent = ++n; requestAnimationFrame(f); })();</script>`;
    await busySite(page, { "/": `<a href="/half">Go</a>`, "/half": half });
    await page.goto("https://app.test/");
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("a"), { onReport: (r) => reports.push(r) });
    expect(page.url()).toBe("https://app.test/half");
    expectReport(reports[0], { outcome: "settled", navigated: true });
    expect(reports[0]!.ms).toBeLessThan(5_000);
    await page.close();
  });

  it("follows a link to a page that changes every frame and holds its thread for 200 ms now and then, without waiting for the cap", async () => {
    const page = await browser.newPage();
    // Hydration-like long tasks: a 200 ms stretch with no frame every 300 ms, which is not a pause
    // between two checks, so the text's run of changes goes on through it.
    const hydrating = `${BUSY}<script>setInterval(() => { const t = performance.now(); while (performance.now() - t < 200); }, 300);</script>`;
    await busySite(page, { "/": `<a href="/hydrating">Go</a>`, "/hydrating": hydrating });
    await page.goto("https://app.test/");
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("a"), { settle: 4_000, onReport: (r) => reports.push(r) });
    expect(page.url()).toBe("https://app.test/hydrating");
    expectReport(reports[0], { outcome: "settled", navigated: true });
    await page.close();
  });

  it("patchright's evaluate takes the fourth argument the sample runs in", async () => {
    const page = await browser.newPage();
    // Read from how they are declared (`isolates`): an upgrade that changes it fails here, rather
    // than turning the sample off.
    expect(isolates(page.mainFrame())).toBe(true);
    expect(isolates(page as unknown as SettleFrame)).toBe(true);
    await page.close();
  });

  it("the page cannot see the sample", async () => {
    const page = await browser.newPage();
    await busySite(page, { "/": `<button>Go</button>${BUSY}` });
    await page.goto("https://app.test/");
    // The names on each world's global object: patchright's fourth argument picks the page's own
    // world (false) or the utility world (true).
    const names = (main: boolean) =>
      page.evaluate(() => Object.getOwnPropertyNames(globalThis).sort(), undefined, undefined, !main);
    const mainBefore = await names(true);
    const utilityBefore = await names(false);
    let mainDuring: string[] = [];
    let utilityDuring: string[] = [];
    await settleAfter(page, async () => {
      // The sample runs from before the action until its first input event.
      mainDuring = await names(true);
      utilityDuring = await names(false);
      await page.click("button");
    });
    // The sample is there, in the utility world, and the page's own world has nothing new.
    expect(utilityDuring.filter((n) => !utilityBefore.includes(n)).length).toBeGreaterThan(0);
    expect(mainDuring).toEqual(mainBefore);
    expect(await names(true)).toEqual(mainBefore);
    expect(mainBefore.filter((n) => /turno/i.test(n))).toEqual([]);
    await page.close();
  });

  it("ends well before a fixed settle on a page that reacts at once, and returns the action's value", async () => {
    const page = await browser.newPage();
    const content = `<button onclick="this.textContent='Done'">Go</button>`;
    // A first click warms the page up, so neither measured click pays for it.
    await page.setContent(content);
    await page.click("button");
    await page.setContent(content);
    const reports: SettleReport[] = [];
    const value = await settleAfter(
      page,
      async () => {
        await page.click("button");
        return 42;
      },
      { onReport: (r) => reports.push(r) },
    );
    expect(value).toBe(42);
    expect(await page.textContent("button")).toBe("Done");
    // The wait's own time, from when the click returned: the click itself, which a loaded CI
    // runner makes slower, is not in it (the 546 ms that failed on ubuntu, node 24, were the click
    // and the wait together, measured against a 500 ms limit). Playwright's own wait sleeps
    // 500 ms after the action at least, so 450 leaves a margin on both sides: a wait that long
    // fails, and the adaptive one takes about 115 ms on a laptop (two frames, a few round trips).
    expectReport(reports[0], { outcome: "settled" });
    expect(reports[0]!.ms).toBeLessThan(450);
    await page.close();
  });

  it("follows a form filled field by field with changes, never the whole page again", async () => {
    const page = await browser.newPage();
    const fields = Array.from(
      { length: 12 },
      (_, i) => `<label>Question ${i + 1} <input name="q${i}"></label><span id="e${i}"></span>`,
    );
    await page.setContent(
      `<main><h1>Request a quote</h1><p id="n" role="status">0 answered</p><form>${fields.join("")}</form></main>
      <script>
        const f = document.querySelector("form");
        f.addEventListener("input", () => {
          document.getElementById("n").textContent = [...f.elements].filter((i) => i.value).length + " answered";
        });
        f.addEventListener("focusout", (e) => {
          document.getElementById("e" + e.target.name.slice(1)).textContent = e.target.value.length < 3 ? "Too short" : "";
        });
      </script>`,
    );
    const tracker = new SnapshotTracker();
    let held = (await tracker.next("about:form", await page.ariaSnapshot({ mode: "ai" }))).snapshot;
    for (let i = 0; i < 12; i++) {
      await page.fill(`input[name=q${i}]`, i % 4 === 3 ? "ab" : `answer ${i + 1}`);
      await page.locator(`input[name=q${i}]`).blur();
      const view = tracker.next("about:form", await page.ariaSnapshot({ mode: "ai" }));
      // The status line and the error messages sit in the form's container: still a few lines.
      expect(view.kind, `step ${i + 1}`).toBe("changes");
      if (view.kind !== "changes") break;
      expect(applyDelta(held, view.text)).toBe(view.snapshot);
      // The field filled is the only field written out; the others stay in `unchanged` lines.
      expect(view.text.match(/textbox/g), view.text).toHaveLength(1);
      held = view.snapshot;
    }
    await page.close();
  });

  it("ends early when its signal aborts, and rethrows the action's error", async () => {
    const page = await browser.newPage();
    await page.setContent(ENDLESS);
    const started = performance.now();
    // A page that never stops changing holds the wait to its ceiling; the signal ends it first.
    await settleAfter(page, async () => {}, { signal: AbortSignal.timeout(150) });
    expect(performance.now() - started).toBeLessThan(450);
    await expect(
      settleAfter(page, async () => {
        throw new Error("no such element");
      }),
    ).rejects.toThrow("no such element");
    await page.close();
  });
  it("reports how the wait ended: settled, with the requests it counted and the telemetry it left out", async () => {
    const page = await browser.newPage();
    // When `/orders` was answered, on the clock `reportedAt` reads too.
    let answeredAt = Number.NaN;
    await page.route("https://app.test/**", async (route) => {
      if (route.request().url().endsWith("/orders")) {
        await new Promise((r) => setTimeout(r, 300));
        await route.fulfill({ contentType: "application/json", body: '{"count":4}' });
        answeredAt = performance.now();
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<p id="n">Three open orders.</p><button>Refresh</button>
          <script>document.querySelector("button").onclick = async () => {
            fetch("https://bam.nr-data.net/1/beacon", { method: "POST", body: "x" }).catch(() => {});
            const { count } = await (await fetch("/orders")).json();
            document.getElementById("n").textContent = count + " open orders.";
          };</script>`,
      });
    });
    // The analytics host never answers: counted as the action's, it holds the wait to its cap.
    await page.route("https://bam.nr-data.net/**", () => {});
    await page.goto("https://app.test/");

    const reports: SettleReport[] = [];
    let reportedAt = Number.NaN;
    await settleAfter(page, () => page.click("button"), {
      ignoreRequests: TELEMETRY_REQUESTS,
      onReport: (r) => {
        reports.push(r);
        reportedAt = performance.now();
      },
    });
    expect(await page.textContent("#n")).toBe("4 open orders.");
    expect(reports).toHaveLength(1);
    expectReport(reports[0], { outcome: "settled", requests: 1, ignored: 1, pending: 0, navigated: false });
    // The wait outlasted the request: `/orders` was answered before the report came. (Its `ms`
    // runs from when the click returned, which a slow runner makes late.)
    expect(answeredAt).toBeLessThan(reportedAt);
    expect(reports[0]!.ms).toBeLessThan(2_000);

    // Without the list, the beacon stays open: the wait ends at a shorter request cap, and says why.
    await page.reload();
    const held: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { requestCapMs: 800, onReport: (r) => held.push(r) });
    expectReport(held[0], { outcome: "unsettled", cause: "requests", requests: 2, ignored: 0, pending: 1 });
    expect(held[0]!.ceilingMs).toBe(500 + 800 + 500);
    expect(held[0]!.ms).toBeGreaterThanOrEqual(1_700);
    await page.close();
  });

  it("names the DOM as what was still changing at the cap, and a longer quiet cap waits it out", async () => {
    const page = await browser.newPage();
    // A click that starts no request, after which the page changes its text in every task for
    // 900 ms, counted from when the page gets the click (`data-clicked-at`), with the loop of
    // ENDLESS: one in animation frames stops when Chrome draws none, and the wait rightly calls
    // the page still then (342 to 370 ms after the click with another tab in front).
    await page.setContent(
      `<p id="t">0</p><button onclick="const at = performance.now(); this.dataset.clickedAt = at; let n = 0; const end = at + 900; const c = new MessageChannel(); c.port1.onmessage = () => { document.getElementById('t').textContent = ++n; if (performance.now() < end) c.port2.postMessage(0); }; c.port2.postMessage(0)">Go</button>`,
    );
    const cut: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { onReport: (r) => cut.push(r) });
    expectReport(cut[0], { outcome: "unsettled", cause: "dom", requests: 0, ceilingMs: 500 });

    const waited: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { quietCapMs: 3_000, onReport: (r) => waited.push(r) });
    const returnedAt = Date.now();
    // The report's time runs from when the click returned, later than the page got it by however
    // long the runner took. Both ends on one clock: when the wait returned, against when the page
    // got the click (its time origin plus `data-clicked-at`), read after and not counted.
    const clickedAt = await page.evaluate(
      () => performance.timeOrigin + Number(document.querySelector("button")!.dataset.clickedAt),
    );
    const sinceClick = returnedAt - clickedAt;
    expectReport(waited[0], { outcome: "settled", requests: 0, ceilingMs: 3_000 });
    expect(sinceClick).toBeGreaterThanOrEqual(900);
    expect(waited[0]!.ms).toBeLessThan(2_500);
    await page.close();
  });

  it("waits for the message a long task of the page posted, though the frames it held back run first", async () => {
    const page = await browser.newPage();
    // The click posts a message that holds the thread for 200 ms and then starts the loop of
    // ENDLESS for 700 ms (`startedAt` holds when the page got the click). After a long task the
    // renderer draws the frames it held back before it runs the loop's first message.
    await page.setContent(
      `<p id="t">0</p><button onclick="go()">Go</button><script>function go() { window.startedAt = performance.now(); window.onmessage = () => { const t = performance.now(); while (performance.now() - t < 200); const at = performance.now(); let n = 0; const c = new MessageChannel(); c.port1.onmessage = () => { document.getElementById("t").textContent = ++n; if (performance.now() < at + 700) c.port2.postMessage(0); }; c.port2.postMessage(0); }; window.postMessage(0, "*"); }</script>`,
    );
    await page.evaluate(() => 0);
    const reports: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { quietCapMs: 3_000, onReport: (r) => reports.push(r) });
    const returnedAt = Date.now();
    const clickedAt = await page.evaluate(
      () => performance.timeOrigin + (window as unknown as { startedAt: number }).startedAt,
      undefined,
      undefined,
      false,
    );
    expectReport(reports[0], { outcome: "settled" });
    expect(returnedAt - clickedAt).toBeGreaterThanOrEqual(900);
    await page.close();
  });

  it("on a page of stock Playwright whose MessageChannel throws, ticks at its frames and leaves no observer", async () => {
    const page = await browser.newPage();
    // The page replaces MessageChannel with one that throws, and counts the observers connected.
    await page.setContent(
      `<button onclick="this.textContent = 'Done'">Go</button><script>window.MessageChannel = function () { throw new Error("no channel"); }; let live = 0; const Base = MutationObserver; window.MutationObserver = class extends Base { observe(...a) { if (!this.on) { this.on = true; live++; } return super.observe(...a); } disconnect() { if (this.on) { this.on = false; live--; } return super.disconnect(); } }; window.liveObservers = () => live;</script>`,
    );
    const main = page.mainFrame();
    // Declared as stock Playwright's `evaluate(pageFunction, arg, options)`: the check runs in the
    // page's world (`isolates`).
    const frame = { evaluate: (fn: never, arg?: unknown) => main.evaluate(fn, arg, undefined, false) };
    expect(isolates(frame as unknown as SettleFrame)).toBe(false);
    const stock = new Proxy(page, {
      get: (target, key) => {
        if (key === "mainFrame") return () => frame;
        if (key === "frames") return () => [frame];
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const reports: SettleReport[] = [];
    await settleAfter(stock, () => page.click("button"), { onReport: (r) => reports.push(r) });
    const live = await main.evaluate(
      () => (window as unknown as { liveObservers(): number }).liveObservers(),
      undefined,
      undefined,
      false,
    );
    expect(live).toBe(0);
    expect(await page.textContent("button")).toBe("Done");
    expectReport(reports[0], { outcome: "settled" });
    expect(reports[0]!.ms).toBeLessThan(450);
    await page.close();
  });

  it("on a page of stock Playwright, closes the check's second port once though closing the first throws", async () => {
    // A replaced MessageChannel with no first port (the check's setup fails at it), or with one
    // whose close throws (the check's stop fails at it). Each second port counts its closes.
    const firsts = {
      missing: "",
      throwing: `const port1 = { set onmessage(f) { this.f = f; }, close() { throw new Error("no close"); } }; port2.postMessage = () => setTimeout(() => port1.f()); return { port1, port2 };`,
    };
    for (const [kind, first] of Object.entries(firsts)) {
      const page = await browser.newPage();
      await page.setContent(
        `<button onclick="this.textContent = 'Done'">Go</button><script>window.closes = []; window.MessageChannel = function () { const i = closes.push(0) - 1; const port2 = { postMessage() {}, close() { closes[i]++; } }; ${first} return { port2 }; };</script>`,
      );
      const main = page.mainFrame();
      const frame = { evaluate: (fn: never, arg?: unknown) => main.evaluate(fn, arg, undefined, false) };
      const stock = new Proxy(page, {
        get: (target, key) => {
          if (key === "mainFrame") return () => frame;
          if (key === "frames") return () => [frame];
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const reports: SettleReport[] = [];
      await settleAfter(stock, () => page.click("button"), { onReport: (r) => reports.push(r) });
      const closes = await main.evaluate(
        () => (window as unknown as { closes: number[] }).closes,
        undefined,
        undefined,
        false,
      );
      expect(closes.length, kind).toBeGreaterThan(0);
      expect(
        closes.every((n) => n === 1),
        `${kind}: ${closes}`,
      ).toBe(true);
      expectReport(reports[0], { outcome: "settled" }, kind);
      await page.close();
    }
  });

  it("waits for a popup the action opens until it loaded, however late its page answers", async () => {
    const page = await browser.newPage();
    // When `/quote` was answered, on the clock `reportedAt` reads too.
    let answeredAt = Number.NaN;
    // Routed on the context: a popup's requests are not the opener page's.
    await page.context().route("https://app.test/**", async (route) => {
      if (route.request().url().endsWith("/quote")) {
        await new Promise((r) => setTimeout(r, 700));
        await route.fulfill({ contentType: "text/html", body: "<title>Quote</title><p>Quote ready.</p>" });
        answeredAt = performance.now();
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<button onclick="window.open('/quote')">Open quote</button>`,
      });
    });
    await page.goto("https://app.test/");
    const popup = page.waitForEvent("popup");
    const reports: SettleReport[] = [];
    let reportedAt = Number.NaN;
    await settleAfter(page, () => page.click("button"), {
      onReport: (r) => {
        reports.push(r);
        reportedAt = performance.now();
      },
    });
    // Answered 700 ms after it was asked for, past `settle`: the wait ended once the popup had loaded.
    const opened = await popup;
    expect(opened.url()).toBe("https://app.test/quote");
    expect(await opened.title()).toBe("Quote");
    expectReport(reports[0], { outcome: "settled", requests: 0, popups: 1, navigated: false });
    expect(answeredAt).toBeLessThan(reportedAt);
    expect(reports[0]!.ceilingMs).toBe(500 + 10_000 + 500);

    // A popup the page opens on its own, later, is not the action's.
    await page.setContent(
      `<button onclick="setTimeout(() => window.open('https://app.test/quote'), 900)">Later</button>`,
    );
    const later: SettleReport[] = [];
    await settleAfter(page, () => page.click("button"), { onReport: (r) => later.push(r) });
    expect(later[0]).toMatchObject({ popups: 0 });
    expect(later[0]!.ms).toBeLessThan(800);
    await page.context().close();
  });

  /**
   * A site on a real HTTP server: `/hop/<n>` redirects n times before `/quote`, which answers after
   * 300 ms; `/empty` answers 204; `/slow` answers after 1.5 s; `/alerting` shows an alert as it
   * loads, 300 ms after it is asked for. `answeredAt` is when a path's last answer was sent, on
   * the test's `performance.now()`.
   */
  async function popupSite(): Promise<{
    url: string;
    asked: (path: string) => Promise<void>;
    answeredAt: (path: string) => number;
    close(): Promise<void>;
  }> {
    const waiting = new Map<string, () => void>();
    const seen = new Set<string>();
    const answered = new Map<string, number>();
    const answer = (path: string, res: { end(body: string): void }, body: string) => {
      res.end(body);
      answered.set(path, performance.now());
    };
    const server: Server = createServer((req, res) => {
      const path = req.url ?? "/";
      seen.add(path);
      waiting.get(path)?.();
      res.setHeader("content-type", "text/html");
      const hop = /^\/hop\/(\d+)$/.exec(path);
      if (hop) {
        const n = Number(hop[1]);
        res.statusCode = 302;
        res.setHeader("location", n > 1 ? `/hop/${n - 1}` : "/quote");
        res.end();
      } else if (path === "/quote") setTimeout(() => answer(path, res, "<title>Quote</title><p>Quote ready.</p>"), 300);
      else if (path === "/slow") setTimeout(() => answer(path, res, "<title>Slow</title>"), 1_500);
      else if (path === "/alerting")
        setTimeout(() => res.end(`<title>Alert</title><script>alert("Held")</script>`), 300);
      else if (path === "/empty") {
        res.statusCode = 204;
        res.end();
      } else
        res.end(
          ["/hop/1", "/hop/3", "/empty", "/slow", "/alerting"]
            .map((to) => `<button id="${to.replace(/\W/g, "")}" onclick="window.open('${to}')">${to}</button>`)
            .join("") + `<button id="noop">Nothing</button>`,
        );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return {
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      asked: (path) => (seen.has(path) ? Promise.resolve() : new Promise((r) => waiting.set(path, r))),
      answeredAt: (path) => answered.get(path) ?? Number.NaN,
      close: () => new Promise((r) => server.close(() => r())),
    };
  }

  // A single input event reaches the page sooner than the session that hears the popup is set up:
  // the first action on a page waits for that session.
  it.each(["mouse.click", "keyboard.press"] as const)(
    "waits for the popup a page's first action opens, when that action is a %s",
    async (how) => {
      const site = await popupSite();
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${site.url}/`);
      const box = (await page.locator("#slow").boundingBox())!;
      if (how === "keyboard.press") await page.focus("#slow");
      const waited: SettleReport[] = [];
      let reportedAt = Number.NaN;
      await settleAfter(
        page,
        () =>
          how === "mouse.click"
            ? page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
            : page.keyboard.press("Enter"),
        {
          onReport: (r) => {
            waited.push(r);
            reportedAt = performance.now();
          },
        },
      );
      // `/slow` answers 1.5 s after it is asked for, long after `settle`: sent before the report came.
      expectReport(waited[0], { outcome: "settled", popups: 1 });
      expect(site.answeredAt("/slow")).toBeLessThan(reportedAt);
      await context.close();
      await site.close();
    },
    20_000,
  );

  it("waits for a popup through its redirects, and not for an answer that opens no page", async () => {
    const site = await popupSite();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${site.url}/`);
    for (const [button, label] of [
      ["#hop1", "one redirect"],
      ["#hop3", "three redirects"],
    ] as const) {
      const popup = page.waitForEvent("popup");
      const reports: SettleReport[] = [];
      let reportedAt = Number.NaN;
      const before = performance.now();
      await settleAfter(page, () => page.click(button), {
        onReport: (r) => {
          reports.push(r);
          reportedAt = performance.now();
        },
      });
      expect(await (await popup).title(), label).toBe("Quote");
      expectReport(reports[0], { outcome: "settled", popups: 1 }, label);
      // `/quote`, at the end of the redirects, was answered for this click before the report came.
      const answeredAt = site.answeredAt("/quote");
      expect(answeredAt, label).toBeGreaterThan(before);
      expect(answeredAt, label).toBeLessThan(reportedAt);
      // Bounded well below the 11 s a popup left waiting for its redirects took before.
      expect(reports[0]!.ms, label).toBeLessThan(8_000);
    }
    // 204: the browser keeps the page it had, and no popup page comes.
    const empty: SettleReport[] = [];
    await settleAfter(page, () => page.click("#empty"), { onReport: (r) => empty.push(r) });
    expect(empty[0]).toMatchObject({ popups: 0 });
    expect(empty[0]!.ms).toBeLessThan(800);
    await context.close();
    await site.close();
  });

  it("does not wait for a popup another page of the context opens", async () => {
    const site = await popupSite();
    const context = await browser.newContext();
    const page = await context.newPage();
    const other = await context.newPage();
    await page.goto(`${site.url}/`);
    await other.goto(`${site.url}/`);
    // While this page's click is waited for, the other page opens a popup that answers after 1.5 s:
    // its first request shows on the context they share.
    const reports: SettleReport[] = [];
    await settleAfter(
      page,
      async () => {
        await page.click("#noop");
        void other.click("#slow").catch(() => {});
        await site.asked("/slow");
      },
      { onReport: (r) => reports.push(r) },
    );
    expect(reports[0]).toMatchObject({ popups: 0 });
    expect(reports[0]!.ms).toBeLessThan(800);
    expect(reports[0]!.ms).toBeLessThanOrEqual(reports[0]!.ceilingMs + 100);
    await context.close();
    await site.close();
  });

  it("ends the MCP server's wait when a popup of the action shows a dialog", async () => {
    const site = await popupSite();
    const context = await browser.newContext();
    // A listener keeps the dialog open, as the server's tabs do; the popup then never loads.
    let shown = false;
    context.on("dialog", () => {
      shown = true;
    });
    const page = await context.newPage();
    await page.goto(`${site.url}/`);
    const tab = {
      page,
      context: { config: {} },
      modalStates: () => [],
      _initializedPromise: Promise.resolve(),
      _raceAgainstModalStates: (action: () => Promise<unknown>) => action(),
      waitForCompletion: async () => {},
    } as unknown as UpstreamTab;
    const reports: SettleReport[] = [];
    // The family's dialog stops the wait, as the tab's own dialog does.
    installAdaptiveWait(
      tab,
      (r) => reports.push(r),
      () => shown,
    );
    await tab.waitForCompletion(() => page.click("#alerting"));
    expect(shown).toBe(true);
    expectReport(reports[0], { outcome: "stopped", popups: 1 });
    expect(reports[0]!.ms).toBeLessThan(2_000);
    await context.close();
    await site.close();
  });

  it("runs a page's first action at once while a dialog is open, the page's own or its popup's", async () => {
    const site = await popupSite();
    for (const [label, open] of [
      ["the page's own dialog", (page: Page) => void page.evaluate(() => alert("Held")).catch(() => {})],
      ["its popup's dialog", (page: Page) => void page.click("#alerting").catch(() => {})],
    ] as const) {
      const context = await browser.newContext();
      // A listener keeps the dialog open, as the server's tabs do.
      const shown = new Promise<Dialog>((r) => context.on("dialog", r));
      const page = await context.newPage();
      await page.goto(`${site.url}/`);
      open(page);
      const dialog = await shown;
      // The first wait on this page: setting up its events must not hold the action that closes it.
      const reports: SettleReport[] = [];
      await settleAfter(page, () => dialog.accept(), { onReport: (r) => reports.push(r) });
      expectReport(reports[0], { outcome: "settled" }, label);
      expect(reports[0]!.ms, label).toBeLessThan(1_000);
      await context.close();
    }
    await site.close();
  }, 20_000);

  it("reports a wait its signal ended as stopped", async () => {
    const page = await browser.newPage();
    await page.setContent(ENDLESS);
    const reports: SettleReport[] = [];
    await settleAfter(page, async () => {}, { signal: AbortSignal.timeout(150), onReport: (r) => reports.push(r) });
    expectReport(reports[0], { outcome: "stopped" });
    await page.close();
  });
});
