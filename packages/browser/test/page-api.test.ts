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
import { applyDelta } from "./helpers/apply-delta.js";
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
    await page.setContent(`<button onclick="this.textContent='Done'">Go</button>`);
    const started = performance.now();
    const value = await settleAfter(page, async () => {
      await page.click("button");
      return 42;
    });
    expect(value).toBe(42);
    expect(await page.textContent("button")).toBe("Done");
    // Playwright's own wait sleeps 500 ms at least; this one ends after two still frames.
    expect(performance.now() - started).toBeLessThan(500);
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
