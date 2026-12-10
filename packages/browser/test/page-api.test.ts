import { type Browser, type Page, chromium } from "patchright-core";
import {
  type SettlePage,
  SnapshotTracker,
  compactSnapshot,
  interactiveRefs,
  readPart,
  settleAfter,
  snapshotDelta,
  tableOfContents,
} from "turno-browser/page";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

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

  it("ends well before a fixed settle on a page that reacts at once, and returns the action's value", async () => {
    const page = await browser.newPage();
    const content = `<button onclick="this.textContent='Done'">Go</button>`;
    // A first click warms the page up, so neither measured click pays for it.
    await page.setContent(content);
    await page.click("button");
    await page.setContent(content);
    const started = performance.now();
    const value = await settleAfter(page, async () => {
      await page.click("button");
      return 42;
    });
    const settled = performance.now() - started;
    expect(value).toBe(42);
    expect(await page.textContent("button")).toBe("Done");
    // The same click with no wait, in this run: what this machine takes for the click alone, the
    // fastest of three, so one slow click does not hide the wait. A loaded CI runner makes both
    // slower (546 ms against a fixed 500 ms limit on ubuntu, node 24). Playwright's own wait
    // sleeps 500 ms after the action at least, so 400 leaves a margin on both sides: a fixed wait
    // adds 500 to 520 ms, the adaptive one about 115 ms on a laptop (two frames, a few round trips).
    let alone = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      await page.setContent(content);
      const t0 = performance.now();
      await page.click("button");
      alone = Math.min(alone, performance.now() - t0);
    }
    expect(settled - alone).toBeLessThan(400);
    await page.close();
  });

  it("ends early when its signal aborts, and rethrows the action's error", async () => {
    const page = await browser.newPage();
    await page.setContent(
      `<p id="t">0</p><script>let n = 0; (function f() { document.getElementById("t").textContent = ++n; requestAnimationFrame(f); })();</script>`,
    );
    const started = performance.now();
    // An endless animation holds the wait to its ceiling; the signal ends it first.
    await settleAfter(page, async () => {}, { signal: AbortSignal.timeout(150) });
    expect(performance.now() - started).toBeLessThan(450);
    await expect(
      settleAfter(page, async () => {
        throw new Error("no such element");
      }),
    ).rejects.toThrow("no such element");
    await page.close();
  });
});
