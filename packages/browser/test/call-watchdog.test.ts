import { randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, popupConfig, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { startXvfb, xvfbMissing } from "./helpers/xvfb.js";

/**
 * A call that cannot finish must not take the server with it: the call watchdog answers it with
 * what was still pending, and the next calls run. And a dialog a click opens (an alert in the
 * answer of a form POST, or one a timer opens later) is reported, and browser_handle_dialog
 * answers it. Against a real Google Chrome (headless), through the built server.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(env: Record<string, string> = {}, headed = false, flags: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "work", ...(headed ? [] : ["--headless"]), ...flags],
    env: { ...sb.env, ...env } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "call-watchdog", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

async function timed(client: Client, name: string, args: Record<string, unknown> = {}) {
  const t0 = performance.now();
  let res: Awaited<ReturnType<Client["callTool"]>>;
  try {
    res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  } catch (error) {
    // The client's own timeout names no call: say which one gave no answer, and after how long.
    const ms = Math.round(performance.now() - t0);
    throw new Error(`${name} gave no answer after ${ms} ms: ${(error as Error).message}`, { cause: error });
  }
  return { text: textOf(res), ms: performance.now() - t0, isError: res.isError === true };
}

/**
 * Opens `url` and waits until it loaded. Under a short call limit the first call, which also starts
 * Chrome, can end at the limit: before its navigation began (then it is not run, and is called
 * again), or while its navigation goes on in the browser. A second navigation of
 * the tab only starts once that one ends, so calling browser_navigate again is never quicker: it
 * meets the same limit while the first is still loading. The tab list answers meanwhile, so this
 * reads it until the tab shows the page, with its title.
 */
async function open(client: Client, url: string): Promise<void> {
  let nav = await timed(client, "browser_navigate", { url });
  // Answered before its navigation began: that one never runs, so the tab is asked again.
  for (let i = 1; i < 3 && nav.text.includes("browser_navigate was not run"); i++)
    nav = await timed(client, "browser_navigate", { url });
  if (nav.text.includes("browser_navigate was not run"))
    throw new Error(`${url} did not open in 3 calls; the last answer: ${nav.text}`);
  if (!nav.isError) return;
  expect(nav.text, "only the call limit ends the navigation").toContain("browser_navigate did not finish within");
  const deadline = Date.now() + 60_000;
  let list = "";
  while (Date.now() < deadline) {
    list = (await timed(client, "browser_tabs", { action: "list" })).text;
    if (list.includes(`](${url})`) && !list.includes(`[](${url})`)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not load: ${list}`);
}

/** When the site last answered `/quote`, in this process's clock. */
let quoteAnsweredAt = 0;
/** How many requests `/hang` got. */
let hangs = 0;

async function site(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.method === "POST") {
      req.resume();
      // A sign-in that refuses the profile chosen: the answer is a page that alerts, then goes back.
      req.on("end", () =>
        setTimeout(
          () =>
            res.end(`<title>checking</title><p>Checking</p><script>alert("Wrong profile");history.back();</script>`),
          500,
        ),
      );
      return;
    }
    if (req.url?.startsWith("/opener")) {
      // The popup is answered `after` ms later, as a slow site's would be.
      const after = new URL(req.url, "http://x").searchParams.get("after") ?? "0";
      res.end(
        `<title>opener</title><button id="pop" onclick="window.open('/popup?after=${after}')">Open quote</button>`,
      );
      return;
    }
    if (req.url?.startsWith("/popup")) {
      const after = Number(new URL(req.url, "http://x").searchParams.get("after") ?? 0);
      // The alert opens as the popup loads: the popup is not done loading until it is answered.
      setTimeout(() => res.end(`<title>alert</title><script>alert("Left open")</script>`), after);
      return;
    }
    if (req.url === "/prompt-opener") {
      // The popup alerts from the click's own handler, before the click's last step (Playwright's,
      // in the opener) has run: what a popup that alerts as it loads does on a busy machine.
      res.end(
        `<title>opener</title><button id="pop" onclick="const w = window.open('about:blank'); w.eval('alert(\\'Left open\\')')">Open quote</button>`,
      );
      return;
    }
    if (req.url?.startsWith("/long")) {
      // A page whose snapshot takes a while; its button opens a popup that alerts `d` ms after it
      // loaded, while the batch takes its snapshot.
      const d = new URL(req.url, "http://x").searchParams.get("d") ?? "0";
      res.end(
        `<title>long</title><button id="pop" onclick="window.open('/tardy?d=${d}')">Open quote</button>` +
          Array.from(
            { length: 3000 },
            (_, i) => `<div><a href="#${i}">Item ${i}</a> <span>Text ${i}</span></div>`,
          ).join(""),
      );
      return;
    }
    if (req.url?.startsWith("/tardy")) {
      const d = Number(new URL(req.url, "http://x").searchParams.get("d") ?? 0);
      res.end(`<title>late</title><p>Quote</p><script>setTimeout(() => alert("Late"), ${d})</script>`);
      return;
    }
    if (req.url === "/quiet-opener") {
      res.end(`<title>opener</title><button id="pop" onclick="window.open('/quote')">Open quote</button>`);
      return;
    }
    if (req.url === "/quote") {
      setTimeout(() => {
        quoteAnsweredAt = performance.now();
        res.end("<title>quote</title><p>Quote ready</p>");
      }, 700);
      return;
    }
    if (req.url === "/alert") {
      res.end(`<title>alert</title><script>setTimeout(() => alert("Left open"), 50)</script>`);
      return;
    }
    if (req.url === "/hang") {
      // Never answers; the server closes the connection when the test ends.
      hangs++;
      return;
    }
    if (req.url === "/fetch-hang") {
      // Its button starts a request that is never answered: the wait after the click waits on it.
      res.end(`<title>fetch</title><button id="send" onclick="fetch('/hang')">Send</button>`);
      return;
    }
    if (req.url === "/slow") {
      setTimeout(() => res.end("<title>slow</title><p>Slow page</p>"), 2500);
      return;
    }
    if (req.url?.startsWith("/early?after=")) {
      // While the call that opens the page, and starts Chrome, still runs: during the navigation,
      // or during the checks turno runs after it.
      const after = Number(req.url.slice("/early?after=".length));
      res.end(`<title>early</title><p>Home</p><script>setTimeout(() => alert("Pick a profile"), ${after})</script>`);
      return;
    }
    if (req.url === "/coop-popup") {
      // Its own browsing context group: the opener stays, cut off (`window.opener` is null).
      res.setHeader("cross-origin-opener-policy", "same-origin");
      res.end(`<title>coop</title><script>alert("Session about to end")</script>`);
      return;
    }
    if (req.url === "/coop-opener" || req.url === "/coop-other-opener") {
      // The same page of the tab's origin, or of another site (the same server under another host name).
      const other = `http://${String(req.headers.host).replace("127.0.0.1", "localhost")}`;
      const popup = req.url === "/coop-opener" ? "/coop-popup" : `${other}/coop-popup`;
      res.end(`<title>opener</title><button id="open" onclick="window.open('${popup}')">Open</button>`);
      return;
    }
    if (req.url === "/frame-alert-on-message") {
      res.end(`<title>frame</title><script>onmessage = () => alert("Session about to end")</script>`);
      return;
    }
    if (req.url === "/frame-alert") {
      res.end(`<title>frame</title><script>alert("Session about to end")</script>`);
      return;
    }
    if (req.url === "/other-site-frame" || req.url === "/frame-popup") {
      // A frame of another site (the same server under another host name), in a renderer of its own.
      const other = `http://${String(req.headers.host).replace("127.0.0.1", "localhost")}`;
      const frame = req.url === "/frame-popup" ? "/frame-alert" : "/frame-alert-on-message";
      res.end(`<title>framed</title><iframe src="${other}${frame}"></iframe>`);
      return;
    }
    if (req.url === "/frame-popup-opener") {
      res.end(`<title>opener</title><button id="open" onclick="window.open('/frame-popup')">Open</button>`);
      return;
    }
    if (req.url === "/other-site-opener") {
      // The same server under another host name: another site, so the popup gets a renderer of its own.
      const other = `http://${String(req.headers.host).replace("127.0.0.1", "localhost")}/later`;
      // A blank popup first, then the other site in it: the popup's opener is known from the start.
      res.end(
        `<title>opener</title><button id="open" onclick="const w = window.open('about:blank'); w.location.href = '${other}'">Open</button>`,
      );
      return;
    }
    if (req.url === "/later") {
      // Just after the load: the call that follows is still reading the page when it opens.
      res.end(`<title>later</title><p>Home</p><script>setTimeout(() => alert("Session about to end"), 110)</script>`);
      return;
    }
    res.end(
      `<title>sign in</title><form method="post" action="/s"><input name="user" value="a"><button id="go">Enter</button></form>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

describe.skipIf(reason !== undefined)(
  reason ? `call watchdog and dialogs (skipped: ${reason})` : "call watchdog and dialogs",
  () => {
    it("answers a call that does not finish with what was pending, and the next calls run", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_SCRIPT_TIMEOUT: "3s" });
      await timed(client, "browser_navigate", { url: `${web.url}/` });
      const stuck = await timed(client, "browser_evaluate", { function: "() => new Promise(() => {})" });
      expect(stuck.isError).toBe(true);
      expect(stuck.ms).toBeLessThan(15_000);
      expect(stuck.text).toContain("browser_evaluate did not finish within 3 s");
      expect(stuck.text).toContain("Still pending: browser_evaluate itself");
      expect(stuck.text).toContain(`on ${web.url}/`);
      const next = await timed(client, "browser_tabs", { action: "list" });
      expect(next.isError, next.text).toBe(false);
      expect(next.ms).toBeLessThan(10_000);
    }, 120_000);

    it("names the phase a call was in when no part of it is named: the wait after a click", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "2s" });
      await open(client, `${web.url}/fetch-hang`);
      hangs = 0;
      let stuck = await timed(client, "browser_click", { target: "#send" });
      // Answered before its action began, on a slow machine: that click never runs, so it is asked again.
      for (let i = 1; i < 3 && stuck.text.includes("browser_click was not run"); i++)
        stuck = await timed(client, "browser_click", { target: "#send" });
      expect([stuck.isError, stuck.ms < 15_000], stuck.text).toEqual([true, true]);
      // What held the wait: the click's request, sent and never answered.
      expect(hangs).toBe(1);
      expect(stuck.text).toContain("browser_click did not finish within 2 s");
      expect(stuck.text).toContain(
        "Still pending: browser_click itself (in the wait after the action for the page to be done with it).",
      );
    }, 120_000);

    it("returns a call whose page opens a dialog, with the dialog, and the next calls answer it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "5s" });
      await open(client, `${web.url}/`);
      const held = await timed(client, "browser_evaluate", {
        function: "() => { setTimeout(() => alert('Wrong profile'), 50); return new Promise(() => {}); }",
      });
      expect(held.text).toContain('["alert" dialog with message "Wrong profile"]');
      expect((await timed(client, "browser_handle_dialog", { accept: true })).isError).toBe(false);
      expect((await timed(client, "browser_snapshot")).text).toContain("Enter");
    }, 120_000);

    it("reports the alert a form POST answered with, and browser_handle_dialog answers it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/` });
      const click = await timed(client, "browser_click", { target: "#go" });
      expect(click.isError, click.text).toBe(false);
      expect(click.text).toContain('["alert" dialog with message "Wrong profile"]');
      const answered = await timed(client, "browser_handle_dialog", { accept: true });
      expect(answered.isError, answered.text).toBe(false);
      expect((await timed(client, "browser_snapshot")).text).toContain("Enter");
    }, 120_000);

    // With a window turno also watches for the person's own input on the page, and that check
    // must not wait on a page a dialog stopped (it held every call until the client gave up).
    it.skipIf(xvfbMissing() !== undefined)(
      "reports the alert a form POST answered with in a Chrome with a window",
      async () => {
        const web = await site();
        onTestFinished(() => web.close());
        const x = await startXvfb();
        onTestFinished(() => x.stop());
        const client = await start({ DISPLAY: x.display }, true);
        await timed(client, "browser_navigate", { url: `${web.url}/` });
        const click = await timed(client, "browser_click", { target: "#go" });
        expect(click.isError, click.text).toBe(false);
        expect(click.text).toContain('["alert" dialog with message "Wrong profile"]');
        for (const [name, args] of [
          ["browser_tabs", { action: "list" }],
          ["browser_handle_dialog", { accept: true }],
          ["browser_snapshot", {}],
        ] as const) {
          const r = await timed(client, name, args);
          expect(r.isError, `${name}: ${r.text}`).toBe(false);
          expect(r.ms, name).toBeLessThan(10_000);
        }
      },
      120_000,
    );

    it("gives a script a longer limit of its own than other calls", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "5s" });
      await open(client, `${web.url}/`);
      // Longer than the call limit, well within the script's own.
      const slow = await timed(client, "browser_evaluate", {
        function: "() => new Promise((resolve) => setTimeout(() => resolve('fetched all'), 8000))",
      });
      expect(slow.isError, slow.text).toBe(false);
      expect(slow.text).toContain("fetched all");
    }, 120_000);

    it("lets calls in another tab run while one tab shows a dialog", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/alert` });
      // Tab 0 shows an alert nobody answers; the agent works in a new tab.
      for (let i = 0; i < 40; i++) {
        const tabs = await timed(client, "browser_tabs", { action: "list" });
        if (tabs.text.includes("Left open")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await timed(client, "browser_tabs", { action: "new" })).isError).toBe(false);
      const slow = await timed(client, "browser_navigate", { url: `${web.url}/slow` });
      expect(slow.isError, slow.text).toBe(false);
      expect(slow.text).toContain("Page Title: slow");
      const script = await timed(client, "browser_evaluate", {
        function: "() => new Promise((resolve) => setTimeout(() => resolve('three seconds'), 3000))",
      });
      expect(script.isError, script.text).toBe(false);
      expect(script.text).toContain("three seconds");
      // Back on tab 0, the dialog is there to answer.
      await timed(client, "browser_tabs", { action: "select", index: 0 });
      expect((await timed(client, "browser_handle_dialog", { accept: true })).isError).toBe(false);
    }, 120_000);

    it("opens a new tab while another tab shows a dialog, however long its page takes, within the call limit", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "5s" });
      // The first call starts Chrome too; the alert can answer it, and tab 0 shows it either way.
      // Answered before its navigation began, it never runs: it is called again, 3 times at most.
      let first = await timed(client, "browser_navigate", { url: `${web.url}/alert` });
      for (let i = 1; i < 3 && first.text.includes("browser_navigate was not run"); i++)
        first = await timed(client, "browser_navigate", { url: `${web.url}/alert` });
      for (let i = 0; i < 40; i++) {
        if ((await timed(client, "browser_tabs", { action: "list" })).text.includes("Left open")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      // The new tab's page answers after 2.5 s, past the second a dialog gives a call that waits on
      // its page: the new tab loads apart from tab 0, so the alert there does not end the call.
      const opened = await timed(client, "browser_tabs", { action: "new", url: `${web.url}/slow` });
      expect(opened.isError, opened.text).toBe(false);
      expect(opened.text).toContain("Page Title: slow");
      // Back on tab 0, the dialog is there to answer.
      await timed(client, "browser_tabs", { action: "select", index: 0 });
      expect((await timed(client, "browser_handle_dialog", { accept: true })).isError).toBe(false);
      // A browser_tabs call that does not finish still meets the call limit.
      const hung = await timed(client, "browser_tabs", { action: "new", url: `${web.url}/hang` });
      expect(hung.isError, hung.text).toBe(true);
      expect(hung.text).toContain("browser_tabs did not finish within 5 s");
      expect(hung.ms).toBeLessThan(15_000);
      // It names the tab that did not finish, not the one with the dialog it was opened from.
      expect(hung.text).not.toContain(`${web.url}/alert`);
      expect(hung.text).not.toContain("Left open");
    }, 120_000);

    it("lists, selects and opens tabs at once while a popup's alert holds its opener's scripts", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      // Below the client's own 60 s: a tab call held by the opener would only end at this limit.
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "30s" });
      await timed(client, "browser_navigate", { url: `${web.url}/opener` });
      const click = await timed(client, "browser_click", { target: "#pop", element: "Open quote" });
      expect(click.text).toContain('"alert" dialog with message "Left open"');
      // The opener shows no dialog of its own, but the popup's holds its scripts: its title too.
      for (const args of [{ action: "list" }, { action: "select", index: 0 }, { action: "new" }, { action: "list" }]) {
        const tabs = await timed(client, "browser_tabs", args);
        expect(tabs.isError, `${args.action}: ${tabs.text}`).toBe(false);
        expect(tabs.ms, args.action).toBeLessThan(10_000);
        expect(tabs.text).toContain(`${web.url}/opener`);
      }
      await timed(client, "browser_tabs", { action: "select", index: 0 });
      const answered = await timed(client, "browser_handle_dialog", { accept: true });
      expect(answered.isError, answered.text).toBe(false);
      expect(answered.ms).toBeLessThan(10_000);
    }, 120_000);

    // A popup that answers late still belongs to the click: the wait after it waits for the popup.
    it.each([0, 400])(
      "returns a click whose popup shows an alert, with the alert, and the next calls answer it (popup answered after %i ms)",
      async (after) => {
        const web = await site();
        onTestFinished(() => web.close());
        const client = await start();
        await timed(client, "browser_navigate", { url: `${web.url}/opener?after=${after}` });
        // The popup's alert blocks the opener's scripts too: the click is the opener's call.
        const click = await timed(client, "browser_click", { target: "#pop", element: "Open quote" });
        expect(click.ms).toBeLessThan(10_000);
        expect(click.text).toContain('"alert" dialog with message "Left open"');
        expect(click.text).not.toContain("ELEMENT_GONE");
        const answered = await timed(client, "browser_handle_dialog", { accept: true });
        expect(answered.isError, answered.text).toBe(false);
        expect(answered.ms).toBeLessThan(10_000);
        // It says it answered on the popup, and how to go back.
        expect(answered.text).toContain("this session now works in tab 1");
        expect(answered.text).toContain("browser_tabs select 0 goes back");
        const tabs = await timed(client, "browser_tabs", { action: "list" });
        expect(tabs.isError, tabs.text).toBe(false);
        expect(tabs.ms).toBeLessThan(10_000);
        const snap = await timed(client, "browser_snapshot");
        expect(snap.isError, snap.text).toBe(false);
        expect(snap.ms).toBeLessThan(10_000);
      },
      120_000,
    );

    // A batch is not watched: its result must not wait on the opener the popup's dialog holds.
    it.each([
      [0, false],
      [400, true],
    ])(
      "returns a batch whose click opens a popup that shows an alert, with the alert (popup answered after %i ms, snapshot %s)",
      async (after, snapshot) => {
        const web = await site();
        onTestFinished(() => web.close());
        const client = await start();
        const opened = await timed(client, "browser_navigate", { url: `${web.url}/opener?after=${after}` });
        expect(opened.isError, opened.text).toBe(false);
        const batch = await timed(client, "browser_batch", {
          snapshot,
          actions: [{ tool: "browser_click", arguments: { target: "#pop", element: "Open quote" } }],
        });
        expect(batch.isError, batch.text).toBe(false);
        expect(batch.ms).toBeLessThan(10_000);
        // The click's wait ends on the alert and returns it; on a busy machine the alert can open
        // before the click's last step instead, and the batch answers with it a second later.
        expect(batch.text).toMatch(/1\. browser_click #pop: (ok|did not finish once a dialog opened)/);
        expect(batch.text).toContain('["alert" dialog with message "Left open"] in another page of this tab\'s family');
        if (snapshot) expect(batch.text).toContain("No snapshot was taken");
        const answered = await timed(client, "browser_handle_dialog", { accept: true });
        expect(answered.isError, answered.text).toBe(false);
        expect(answered.ms).toBeLessThan(10_000);
      },
      120_000,
    );

    // The popup's alert opens before the click's last step, which then cannot finish: the batch
    // answers with the alert a second later instead of failing the click at its 5 s timeout.
    it("returns a batch whose click's popup alerts before the click is done, with the alert, and runs no further action", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/prompt-opener` });
      const batch = await timed(client, "browser_batch", {
        actions: [{ tool: "browser_click", arguments: { target: "#pop", element: "Open quote" } }],
      });
      expect(batch.isError, batch.text).toBe(false);
      expect(batch.ms).toBeLessThan(10_000);
      expect(batch.text).toContain("1. browser_click #pop: did not finish once a dialog opened");
      expect(batch.text).toContain('["alert" dialog with message "Left open"] in another page of this tab\'s family');
      const answered = await timed(client, "browser_handle_dialog", { accept: true });
      expect(answered.isError, answered.text).toBe(false);
      expect(answered.ms).toBeLessThan(10_000);

      // With an action after it: that one would be held too, so it does not run.
      await timed(client, "browser_navigate", { url: `${web.url}/prompt-opener` });
      const two = await timed(client, "browser_batch", {
        actions: [
          { tool: "browser_click", arguments: { target: "#pop", element: "Open quote" } },
          { tool: "browser_click", arguments: { target: "#pop", element: "Open quote" } },
        ],
      });
      expect(two.isError, two.text).toBe(true);
      expect(two.ms).toBeLessThan(10_000);
      expect(two.text).toContain(
        "Action 1 of 2 (browser_click #pop) did not finish once a dialog opened in another page of this tab's family; the last action did not run.",
      );
      expect(two.text).not.toContain("2. browser_click");
      expect(two.text).toContain('["alert" dialog with message "Left open"] in another page of this tab\'s family');
      const again = await timed(client, "browser_handle_dialog", { accept: true });
      expect(again.isError, again.text).toBe(false);
    }, 120_000);

    // A wait by time is not held by the dialog, and a call of its own of browser_wait_for is not
    // answered with it: in a batch it runs to its end too.
    it("lets a batch's wait run to its end when a popup alerts during it, as a call of its own does", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({}, false, popupConfig(sb.home));
      await timed(client, "browser_navigate", { url: `${web.url}/prompt-opener` });
      const batch = await timed(client, "browser_batch", {
        snapshot: false,
        actions: [
          {
            tool: "browser_evaluate",
            arguments: { function: "() => { setTimeout(() => window.open('/later'), 300); return 'soon'; }" },
          },
          { tool: "browser_wait_for", arguments: { time: 2.5 } },
          { tool: "browser_wait_for", arguments: { time: 0.1 } },
        ],
      });
      expect(batch.isError, batch.text).toBe(false);
      expect(batch.text).not.toContain("did not finish once a dialog opened");
      expect(batch.text).toMatch(/2\. browser_wait_for[^\n]*: ok/);
      expect(batch.text).toMatch(/3\. browser_wait_for[^\n]*: ok/);
      const answered = await timed(client, "browser_handle_dialog", { accept: true });
      expect(answered.isError, answered.text).toBe(false);
    }, 120_000);

    // The popup's dialog opens while the batch takes its snapshot of the tab, which then cannot finish.
    it("returns a batch whose popup shows an alert while the batch takes its snapshot, with the alert", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/long?d=300` });
      const batch = await timed(client, "browser_batch", {
        snapshot: true,
        actions: [{ tool: "browser_click", arguments: { target: "#pop", element: "Open quote" } }],
      });
      expect(batch.isError, batch.text).toBe(false);
      expect(batch.ms).toBeLessThan(10_000);
      expect(batch.text).toContain('["alert" dialog with message "Late"] in another page of this tab\'s family');
      expect(batch.text).toContain("No snapshot was taken");
      const answered = await timed(client, "browser_handle_dialog", { accept: true });
      expect(answered.isError, answered.text).toBe(false);
      expect(answered.ms).toBeLessThan(10_000);
    }, 120_000);

    // Once the popup is in front, the opener draws a frame a second (live view on) or none at all
    // (hidden, live view off): the wait must not count on its frames.
    it.each([true, false])(
      "waits for a popup that answers after settle about as long as it takes (live view %s)",
      async (live) => {
        const web = await site();
        onTestFinished(() => web.close());
        writeIdentitySettings("work", { live: { enabled: live } }, sb.env);
        const client = await start();
        await timed(client, "browser_navigate", { url: `${web.url}/quiet-opener` });
        quoteAnsweredAt = 0;
        const res = await client.callTool({
          name: "browser_click",
          arguments: { target: "#pop", element: "Open quote", _meta: { json: true } },
        });
        const returnedAt = performance.now();
        expect(res.isError ?? false, textOf(res)).toBe(false);
        const wait = (JSON.parse(textOf(res)) as { turno?: { wait?: { ms: number; popups: number } } }).turno?.wait;
        expect(wait, textOf(res)).toMatchObject({ outcome: "settled", popups: 1 });
        // The site answers the popup 700 ms after its request, which comes while the click still
        // runs: the wait, counted from the click's end, can be shorter than 700 ms. It waited for
        // the popup when the click returned after the answer.
        expect(quoteAnsweredAt, "the popup was not answered before the click returned").toBeGreaterThan(0);
        expect(returnedAt).toBeGreaterThanOrEqual(quoteAnsweredAt);
        // About as long as it takes: counting the opener's frames took 2.4 s with the live view and
        // 3.7 s without it.
        expect(wait!.ms).toBeLessThan(1_800);
      },
      120_000,
    );

    // The first call starts Chrome, so its tab does not exist yet when it begins: the watchdog
    // finds the tab when the dialog opens, or the call waits out the whole limit.
    it.each([0, 1])(
      "answers the first call, the one that starts Chrome, with a dialog its page opens (%i ms)",
      async (after) => {
        const web = await site();
        onTestFinished(() => web.close());
        const client = await start();
        const nav = await timed(client, "browser_navigate", { url: `${web.url}/early?after=${after}` });
        // Upstream reports it when the navigation itself meets it; the watchdog, when turno's checks
        // after the navigation do.
        expect(nav.text).toContain('"alert" dialog with message "Pick a profile"');
        // The call includes starting Chrome, which a cold CI runner takes over 10 s to do; waiting
        // out the call limit would take 50 s (the limit the sandbox sets).
        expect(nav.ms).toBeLessThan(30_000);
        const answered = await timed(client, "browser_handle_dialog", { accept: true });
        expect(answered.isError, answered.text).toBe(false);
      },
      120_000,
    );

    // A popup of another site (COOP or not) and a frame of another site (in the tab, or in a popup
    // of the tab's origin) run in a renderer of their own: their alert holds nothing of the tab,
    // so the tab's web storage is read after the call as with no dialog. `then` runs in the tab once
    // the value is kept: it has the frame alert, or keeps the tab's renderer at work a moment so
    // that the read takes a while. A popup of the tab's origin stays in the tab's group, COOP or
    // not, so its alert holds the read of it: the result waits, and the call names its tab.
    const busy = "setTimeout(() => { const t = Date.now(); while (Date.now() - t < 400); })";
    it.each([
      ["a popup of another site", "/other-site-opener", "", true],
      ["a popup of another site that COOP cut off", "/coop-other-opener", "", true],
      ["a frame of another site in the tab", "/other-site-frame", "frames[0].postMessage('go', '*')", true],
      ["a frame of another site in a popup of the tab's origin", "/frame-popup-opener", busy, true],
      ["a popup of the tab's origin that COOP cut off", "/coop-opener", "", false],
    ])(
      "reads the value a tab keeps in web storage while %s shows an alert",
      async (_, path, then, shown) => {
        const web = await site();
        onTestFinished(() => web.close());
        const client = await start();
        await timed(client, "browser_navigate", { url: `${web.url}${path}` });
        if (path.endsWith("-opener")) {
          await timed(client, "browser_click", { target: "#open", element: "Open" });
          // The opener's tab list does not show the popup's dialog: the popup's tab does, once selected.
          let seen = "";
          for (let i = 0; i < 40 && !seen.includes("Session about to end"); i++) {
            const tabs = await timed(client, "browser_tabs", { action: "list" });
            if (tabs.text.includes("- 1:"))
              seen = (await timed(client, "browser_tabs", { action: "select", index: 1 })).text;
            if (!seen.includes("Session about to end")) await new Promise((r) => setTimeout(r, 50));
          }
          expect(seen).toContain("Session about to end");
          await timed(client, "browser_tabs", { action: "select", index: 0 });
        }
        const token = randomBytes(24).toString("base64url");
        const kept = await timed(client, "browser_evaluate", {
          function: `() => { localStorage.setItem("session", ${JSON.stringify(token)}); ${then}; return "value:" + ${JSON.stringify(token)}; }`,
        });
        expect(kept.text).not.toContain(token);
        if (shown) {
          expect(kept.isError, kept.text).toBe(false);
          expect(kept.text).toContain("value:[masked]");
        } else {
          expect(kept.isError, kept.text).toBe(true);
          expect(kept.text).toMatch(/Tab 1 \(http:\/\/127\.0\.0\.1:\d+\/coop-popup\) shows a dialog/);
        }
      },
      120_000,
    );

    // A script's result is shown once the page's web storage has been read after it. When that read
    // ends without the items (here the page shows a dialog right after the script; a page that does
    // not answer within the read's limit is the storage guard's test), the result waits for the
    // next call, and the call says so.
    it("shows a script's result only once the page's web storage was read after it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/` });
      const token = randomBytes(24).toString("base64url");
      const kept = await timed(client, "browser_evaluate", {
        function: `() => { localStorage.setItem("session", ${JSON.stringify(token)}); setTimeout(() => alert("Session about to end")); return "value:" + ${JSON.stringify(token)}; }`,
      });
      expect(kept.text).not.toContain(token);
      expect(kept.text).toContain("browser_evaluate ran, but its result is not shown");
    }, 120_000);

    it("reports an alert a timer opens after the page loaded", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/later` });
      let seen = "";
      for (let i = 0; i < 20 && !seen.includes("Session about to end"); i++) {
        const tabs = await timed(client, "browser_tabs", { action: "list" });
        // A call the dialog caught midway answers with it a second later, not at the limit.
        expect(tabs.ms).toBeLessThan(10_000);
        seen = tabs.text;
        if (!seen.includes("Session about to end")) await new Promise((r) => setTimeout(r, 50));
      }
      expect(seen).toMatch(/"alert" dialog with message "Session about to end"/);
      expect((await timed(client, "browser_handle_dialog", { accept: true })).isError).toBe(false);
    }, 120_000);
  },
);
