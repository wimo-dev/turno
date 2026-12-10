import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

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

async function start(env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "work", "--headless"],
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
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  return { text: textOf(res), ms: performance.now() - t0, isError: res.isError === true };
}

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
    if (req.url === "/later") {
      res.end(`<title>later</title><p>Home</p><script>setTimeout(() => alert("Session about to end"), 300)</script>`);
      return;
    }
    res.end(
      `<title>sign in</title><form method="post" action="/s"><input name="user" value="a"><button id="go">Enter</button></form>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

describe.skipIf(reason !== undefined)(
  reason ? `call watchdog and dialogs (skipped: ${reason})` : "call watchdog and dialogs",
  () => {
    it("answers a call that does not finish with what was pending, and the next calls run", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "3s" });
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

    it("returns a call whose page opens a dialog, with the dialog, and the next calls answer it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "3s" });
      await timed(client, "browser_navigate", { url: `${web.url}/` });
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

    it("reports an alert a timer opens after the page loaded", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const client = await start();
      await timed(client, "browser_navigate", { url: `${web.url}/later` });
      let seen = "";
      for (let i = 0; i < 20 && !seen.includes("Session about to end"); i++) {
        seen = (await timed(client, "browser_tabs", { action: "list" })).text;
        if (!seen.includes("Session about to end")) await new Promise((r) => setTimeout(r, 250));
      }
      expect(seen).toContain('["alert" dialog with message "Session about to end"]');
      expect((await timed(client, "browser_handle_dialog", { accept: true })).isError).toBe(false);
    }, 120_000);
  },
);
