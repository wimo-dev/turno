import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, type Locator, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveFailure } from "../src/diagnose.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The one click turno makes on a target that never holds still, against a real Google Chrome
 * (headless), when the click times out: it counts as made only when Playwright says it sent it,
 * never because the page went somewhere meanwhile.
 */

const reason = chromeUnavailable();

/** The stock click's error on a target that never held still. */
const MOVING = `TimeoutError: locator.click: Timeout 1500ms exceeded.
Call log:
  - waiting for locator('#mine')
  - attempting click action
    - waiting for element to be visible, enabled and stable
      - element is not stable`;

/**
 * `go` runs as the click begins. `/gone`: the target goes away, then the page navigates by itself
 * (`to`: a timer to another page, a timer to the target's own address, or a meta refresh).
 * `/link`: nothing goes away, so the click is sent and starts loading the target's own address.
 * `/held`: as `/link`, but the link's click handler holds the page longer than the click's time, so
 * Playwright is still sending the click when that time runs out.
 * The pages it can go to answer after the click's own time.
 */
function pageFor(path: string, to: string | null): string {
  const leave =
    to === "meta"
      ? `const m = document.createElement("meta"); m.httpEquiv = "refresh"; m.content = "0;url=/other-slow"; document.head.append(m);`
      : `setTimeout(() => { location.href = ${JSON.stringify(to === "own" ? "/mine-slow" : "/other-slow")}; }, 100);`;
  const go = path === "/gone" ? `document.getElementById("mine").remove(); ${leave}` : "";
  const hold =
    path === "/held"
      ? `document.getElementById("mine").addEventListener("click", () => { const t = Date.now(); while (Date.now() - t < 2600) {} });`
      : "";
  return `<title>moving</title><a id="mine" href="/mine-slow" style="display:block;width:120px;height:40px">Mine</a>
    <script>window.go = () => { ${go} }; ${hold}</script>`;
}

describe.skipIf(reason)(
  `the one click on a moving target with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`,
  () => {
    let home: Sandbox;
    let browser: Browser;
    let base: string;
    const requested = new Set<string>();
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      requested.add(url.pathname);
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (url.pathname.endsWith("-slow")) {
        setTimeout(() => res.end(`<title>${url.pathname}</title>`), 3_500);
        return;
      }
      res.end(pageFor(url.pathname, url.searchParams.get("to")));
    });
    beforeAll(async () => {
      home = sandbox();
      browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
      await browser?.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      home?.cleanup();
    });

    /** The answer turno gives on `path` after the stock click failed, with `go` run as the click begins. */
    async function answer(path: string): Promise<string> {
      const page: Page = await browser.newPage();
      await page.goto(`${base}${path}`);
      const proto = Object.getPrototypeOf(page.locator("#mine")) as { click: Locator["click"] };
      const click = proto.click;
      proto.click = async function (this: Locator, options) {
        await page.evaluate("window.go()", undefined, { isolatedContext: false });
        return click.call(this, options);
      };
      try {
        const failed = { isError: true, content: [{ type: "text" as const, text: `### Error\n${MOVING}` }] };
        const res = await resolveFailure(page, "browser_click", { target: "#mine" }, failed, false);
        return `${res.isError ? "error" : "ok"} ${(res.content[0] as { text: string }).text}`;
      } finally {
        proto.click = click;
        await page.close();
      }
    }

    it("does not report a click on a target that went away, whatever the page does by itself next", async () => {
      for (const [to, sent] of [
        ["timer", "/other-slow"],
        ["own", "/mine-slow"],
        ["meta", "/other-slow"],
      ] as const) {
        requested.clear();
        const text = await answer(`/gone?to=${to}`);
        // The page did go somewhere while Playwright waited for the target.
        expect(requested.has(sent), to).toBe(true);
        expect(text, to).toMatch(/^error ### Error\nELEMENT_GONE: Could not click /);
        expect(text, to).not.toMatch(/clicked once|Clicked /);
      }
    }, 60_000);

    it("reports a click Playwright sent as made, and says the page it started is still loading", async () => {
      const text = await answer("/link");
      expect(text).toMatch(
        /^ok ### Result\nClicked .* The page is going to the target's own address, and had not answered /,
      );
      expect(text).toContain("keeps loading in this tab");
      expect(text).toMatch(
        /\nNext: wait for that page to load \(browser_wait_for\) before a snapshot; do not click #mine again\.$/,
      );
    }, 60_000);

    it("does not answer a click the page held while it was being sent as gone, and tells the agent to wait", async () => {
      requested.clear();
      const text = await answer("/held");
      // The click did run: its link went on to load the target's own address.
      expect(requested.has("/mine-slow")).toBe(true);
      expect(text).toMatch(
        /^error ### Error\nELEMENT_NOT_STABLE: .*turno started one click where it was, but cannot confirm/,
      );
      expect(text).toMatch(
        /\nNext: wait for the page to settle \(browser_wait_for\) before a snapshot; do not click #mine again\.$/,
      );
      expect(text).not.toMatch(/GONE|take a snapshot/);
    }, 60_000);
  },
);
