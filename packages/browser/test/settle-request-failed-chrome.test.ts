import { type Server, createServer } from "node:http";
import { type Browser, type Page, chromium } from "patchright-core";
import { type SettleReport, settleAfter } from "turno-browser/page";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The wait after an action and a request that fails after its answer came: Playwright reports it
 * failed but never settles its `finished()`, which the wait waited on, so it held the wait to its
 * ceiling.
 *
 * Skipped, with the reason in the suite name, when Chrome is missing or cannot start (or with
 * TURNO_SKIP_CHROME=1).
 */

const reason = chromeUnavailable();

/** The pages of the current test, by path. */
let pages: Record<string, string> = {};
let server: Server;
let url = "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Checks a wait's report against `want`, and shows the whole report when it does not match. */
function expectReport(report: SettleReport | undefined, want: Partial<SettleReport>): void {
  expect(report, JSON.stringify(report)).toMatchObject(want);
}

describe.skipIf(reason)(`a request that fails after its answer${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let home: Sandbox;
  let browser: Browser;
  beforeAll(async () => {
    // `/hold` sends its headers and a first part, and never the rest; `/slow?ms=n` answers after
    // n ms; `/stream` sends its headers and a first part, then the rest 5 s later.
    server = createServer(async (req, res) => {
      const at = new URL(req.url ?? "/", "http://x");
      if (at.pathname === "/hold") {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.write("first part ");
      }
      if (at.pathname === "/slow") {
        await sleep(Number(at.searchParams.get("ms")));
        return res.end("slow done");
      }
      if (at.pathname === "/stream") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first part ");
        await sleep(5_000);
        return res.end("rest");
      }
      res.setHeader("content-type", "text/html");
      return res.end(pages[at.pathname] ?? "");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    home = sandbox();
    browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
  });
  afterAll(async () => {
    await browser?.close();
    home?.cleanup();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
  });

  /**
   * Opens `/` of `site` in a fresh context and runs `act` under the wait. `log` holds the
   * answers, ends and failures of the requests the action started, by path, in order.
   */
  async function waitAfter(site: Record<string, string>, act: (page: Page) => Promise<unknown>) {
    pages = site;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${url}/`);
    await page.waitForLoadState("load");
    const log: string[] = [];
    const path = (at: string) => new URL(at).pathname;
    page.on("response", (r) => log.push(`response ${path(r.url())}`));
    page.on("requestfinished", (r) => log.push(`finished ${path(r.url())}`));
    page.on("requestfailed", (r) => log.push(`failed ${path(r.url())}`));
    let report: SettleReport | undefined;
    await settleAfter(page, () => act(page), { onReport: (r) => (report = r) });
    return { page, context, report, log };
  }

  it("ends a request whose body the page aborts after its headers", async () => {
    const { page, context, report, log } = await waitAfter(
      {
        "/": `<button onclick="const c = new AbortController(); fetch('/stream', { signal: c.signal }).then((r) => { setTimeout(() => c.abort(), 50); return r.text(); }).catch(() => { document.getElementById('o').textContent = 'stopped'; })">Go</button><p id="o"></p>`,
      },
      (p) => p.click("button"),
    );
    // Before: the request failed but its `finished()` never settled, `unsettled` at 6 s.
    expectReport(report, { outcome: "settled", requests: 1, pending: 0 });
    expect(report!.ms).toBeLessThan(3_000);
    expect(log).toEqual(["response /stream", "failed /stream"]);
    expect(await page.textContent("#o")).toBe("stopped");
    await context.close();
  });

  it("ends a child frame's request when that frame navigates, and still waits for the top one's", async () => {
    const { page, context, report, log } = await waitAfter(
      {
        // The top page's own script fetches, so its answer is written in the top page.
        "/": `<p id="o"></p><iframe name="kid" src="/child"></iframe><script>function load() { fetch('/slow?ms=600').then((r) => r.text()).then((t) => { document.getElementById('o').textContent = t; }); }</script>`,
        "/child": `<button onclick="parent.load(); fetch('/hold').then(() => { location.href = '/child2'; })">Go</button>`,
        "/child2": `<p>next</p>`,
      },
      async (p) => {
        const kid = p.frame({ name: "kid" })!;
        await kid.waitForLoadState("load");
        await kid.click("button");
      },
    );
    // Before: the child's `/hold`, cut by its navigation, held the wait until 6 s.
    expectReport(report, { outcome: "settled", requests: 3, pending: 0 });
    expect(report!.ms).toBeLessThan(3_000);
    expect(log.filter((l) => l.endsWith("/hold"))).toEqual(["response /hold", "failed /hold"]);
    // The top frame's 600 ms fetch held the wait until it was done.
    expect(log).toContain("finished /slow");
    expect(await page.textContent("#o")).toBe("slow done");
    await context.close();
  });
});
