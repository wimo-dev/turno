import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { sandbox } from "./helpers/sandbox.js";

/**
 * The devtools start tools after browser_login on a real Google Chrome, through the server dist/:
 * refused while the sign-in page keeps its filled fields, allowed once another document loads.
 */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const PAGES: Record<string, string> = {
  // A sign-in that stays on the same document and keeps its fields after submit.
  "/login": `<form onsubmit="event.preventDefault(); document.title = 'sent'"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
  "/next": "<p>next</p>",
};

describe.skipIf(reason !== undefined)(reason ? `devtools held (skipped: ${reason})` : "devtools held", () => {
  it("refuses browser_start_tracing and browser_start_video while browser_login holds the page", async () => {
    const sb = sandbox();
    fakeSecretStore(sb);
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      res.writeHead(200, { "content-type": "text/html" }).end(PAGES[path] ?? "ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    addIdentity("dh", sb.env);
    const entry = { urls: [`${base}/login`], username: "fixture-user@example.com", password: "fixture-pass-1234" };
    await vaultAdd("dh", "local", entry, { env: sb.env });
    vaultSetSubmit("dh", "confirm", { env: sb.env });
    const [args, env] = [[bin, "--identity", "dh", "--headless"], sb.env as Record<string, string>];
    const client = new Client({ name: "devtools-held-chrome", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await stopSandboxProcesses(sb.home);
      await new Promise((resolve) => server.close(resolve));
      sb.cleanup();
    });
    await client.connect(new StdioClientTransport({ command: process.execPath, args, env, cwd: sb.home }));
    const call = async (name: string, a: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: a }, undefined, { timeout: 120_000 });
      return `${res.isError ? "error: " : ""}${(res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n")}`;
    };
    const held =
      /^error: ### Error\nbrowser_start_(tracing|video) cannot start while a page holds values browser_login filled/;

    await call("browser_navigate", { url: `${base}/login` });
    expect(await call("browser_login", { site: "local" })).not.toMatch(/^error/);
    expect(await call("browser_start_tracing")).toMatch(held);
    expect(await call("browser_start_video")).toMatch(held);
    // Submitted, the page keeps its fields on the same document: still held.
    const button = /button "Sign in"[^\n]*\[ref=(\w+)\]/.exec(await call("browser_snapshot"))?.[1];
    expect(button).toBeDefined();
    expect(await call("browser_click", { element: "Sign in", target: button })).not.toMatch(/^error/);
    expect(await call("browser_start_tracing")).toMatch(held);
    expect(await call("browser_start_video")).toMatch(held);
    // Another document: the page is no longer held, so a trace starts and stops.
    await call("browser_navigate", { url: `${base}/next` });
    expect(await call("browser_start_tracing")).not.toMatch(/^error/);
    expect(await call("browser_stop_tracing")).not.toMatch(/^error/);
  }, 180_000);
});
