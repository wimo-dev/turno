import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The passkey watch set before an action waits for the page's own frame up to 10 s: a page busy a
 * few seconds gets its action, one busy longer gets none, and the error names the step it did not
 * answer. Against a real Google Chrome (headless, with the live view, so the watch is on), through
 * the built server.
 */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
let server: Server | undefined;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/**
 * A site: `/signin?busy=<ms>&then=<ms>` is a sign-in page whose "Continue" button
 * titles it "clicked", and whose main thread is busy for `busy` the first time a script reads its
 * `CredentialsContainer`, as the passkey watch does when it wraps the page, and then `then` more in
 * the task after it, as the watch checks its wrapper; any other path is a plain page.
 */
async function site(): Promise<string> {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = u.pathname;
    if (path === "/favicon.ico") return void res.end();
    res.setHeader("content-type", "text/html");
    if (path === "/signin")
      return void res.end(
        `<title>sign in</title><input type="password" id="pw"><button id="go" type="button" onclick="document.title = 'clicked'">Continue</button>
        <script>
          const real = window.CredentialsContainer;
          let held = false;
          Object.defineProperty(window, "CredentialsContainer", { configurable: true, get() {
            if (!held) {
              held = true; const t = Date.now(); while (Date.now() - t < ${Number(u.searchParams.get("busy") ?? 0)});
              setTimeout(() => { const t2 = Date.now(); while (Date.now() - t2 < ${Number(u.searchParams.get("then") ?? 0)}); });
            }
            return real;
          } });
        </script>`,
      );
    res.end(`<title>${path.slice(1) || "home"}</title><p>${path}</p>`);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

async function start(env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "site", "--headless"],
    env: { ...sb.env, ...env } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "passkey-arm", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const t0 = Date.now();
  try {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
    const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
    return { text, isError: res.isError === true, ms: Date.now() - t0, at: Date.now() };
  } catch (error) {
    return { text: String(error), isError: true, ms: Date.now() - t0, at: Date.now() };
  }
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Opens `/signin?<query>` in a browser already started. With a 3 s call limit the first call, which
 * starts Chrome, can be answered while Chrome is still starting, and go on: a click after it then
 * finds its passkey watch on the blank first tab, and waits for its target until the navigation
 * shows it, on a document the watch never saw. So a plain page first, until it answers.
 */
async function openSignin(client: Client, url: string, query: string): Promise<void> {
  // Answered before its navigation began, a navigate never runs: it is called again, up to 3 times.
  let first = await call(client, "browser_navigate", { url: `${url}/` });
  for (let i = 1; i < 3 && first.text.includes("browser_navigate was not run"); i++)
    first = await call(client, "browser_navigate", { url: `${url}/` });
  if (first.text.includes("browser_navigate was not run"))
    throw new Error(`${url}/ did not open in 3 calls; the last answer: ${first.text}`);
  await expect
    .poll(
      async () => {
        const read = await call(client, "browser_evaluate", { function: "() => document.title" });
        return !read.isError && read.text.includes('"home"');
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  const opened = await call(client, "browser_navigate", { url: `${url}/signin?${query}` });
  expect(opened.isError, opened.text).toBe(false);
}

describe.skipIf(reason !== undefined)(
  reason ? `the passkey watch's bound (skipped: ${reason})` : "the passkey watch's bound",
  () => {
    it("waits for the passkey watch of a page that holds its main thread 3 s, then clicks", async () => {
      const url = await site();
      const client = await start();
      await call(client, "browser_navigate", { url: `${url}/signin?busy=3000` });
      const clicked = await call(client, "browser_click", { target: "#go", element: "Continue button" });
      expect(clicked.isError, clicked.text).toBe(false);
      expect(clicked.ms).toBeGreaterThan(2_500);
      expect((await call(client, "browser_evaluate", { function: "() => document.title" })).text).toContain(
        '"clicked"',
      );
    }, 120_000);

    it("does not click when the passkey watch is not set within 10 s, and names the step", async () => {
      const url = await site();
      const client = await start();
      await call(client, "browser_navigate", { url: `${url}/signin?busy=14000` });
      const clicked = await call(client, "browser_click", { target: "#go", element: "Continue button" });
      expect(clicked.isError, clicked.text).toBe(true);
      // Refused at 10 s; the call then ends once turno's own check after the call, for the person's
      // input in the window, has its answer from the page.
      expect(clicked.ms).toBeGreaterThan(9_500);
      expect(clicked.ms).toBeLessThan(17_000);
      expect(clicked.text).toContain(
        "browser_click was not run: turno could not set its passkey watch on the page within 10 s, as the page did not answer (wrapping the page's passkey methods, in its main world). Nothing was done.",
      );
      // The page frees at 14 s: the click it was not given does not run then.
      await settle(5_000);
      expect((await call(client, "browser_evaluate", { function: "() => document.title" })).text).toContain(
        '"sign in"',
      );
    }, 120_000);

    it("names in a second call's answer the step of the watch it shares with an answered one", async () => {
      const url = await site();
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "3s" });
      await openSignin(client, url, "busy=4500&then=9000");
      // The first click is answered at 3 s while the watch wraps the page (busy until 4.5 s).
      const first = await call(client, "browser_click", { target: "#go", element: "Continue button" });
      expect(first.text).toContain(
        "Still pending: the passkey watch turno sets on the page, before the call: wrapping",
      );
      // The second waits on the same watch, which moves on to its check at 4.5 s: its answer names that.
      const second = await call(client, "browser_click", { target: "#go", element: "Continue button" });
      expect(second.text).toContain("browser_click did not finish within 3 s");
      expect(second.text).toContain(
        "Still pending: the passkey watch turno sets on the page, before the call: checking the wrapper, in the page's main world.",
      );
    }, 120_000);

    it("names the step of the watch in the call limit's answer", async () => {
      const url = await site();
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "3s" });
      await openSignin(client, url, "busy=14000");
      const clicked = await call(client, "browser_click", { target: "#go", element: "Continue button" });
      expect(clicked.isError, clicked.text).toBe(true);
      expect(clicked.text).toContain("browser_click did not finish within 3 s");
      expect(clicked.text).toContain(
        "Still pending: the passkey watch turno sets on the page, before the call: wrapping the page's passkey methods, in its main world.",
      );
      // The watch's bound refuses the click at 10 s, so it does not run when the page frees.
      await settle(13_000);
      expect((await call(client, "browser_evaluate", { function: "() => document.title" })).text).toContain(
        '"sign in"',
      );
    }, 120_000);
  },
);
