import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The wait after an action, on a page with a child frame whose navigation never commits (it
 * stays at about:blank, as seen live on a web app). Against a real Google Chrome (headless),
 * through the built server. The silent frame itself is covered by `action-wait-frames.test.ts`:
 * here patchright's utility world answers for such a frame, and this checks the whole path.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
let web: { server: Server; port: number };
const running: StdioClientTransport[] = [];

beforeAll(async () => {
  const server = createServer((req, res) => {
    if (req.url === "/never") return; // holds the socket open, never answers
    res.setHeader("content-type", "text/html");
    res.end(
      `<title>quote</title><button id="go" onclick="document.getElementById('out').textContent = 'done'">Quote</button>` +
        `<p id="out"></p><iframe src="/never"></iframe>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  web = { server, port: (server.address() as { port: number }).port };
});
afterAll(async () => {
  web.server.closeAllConnections();
  await new Promise((resolve) => web.server.close(resolve));
});
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

describe.skipIf(reason !== undefined)(reason ? `silent frames (skipped: ${reason})` : "silent frames", () => {
  it("answers a navigation and a click on a page whose iframe never loads", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "work", "--headless"],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    running.push(transport);
    const client = new Client({ name: "silent-frames", version: "0.0.0" });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const t0 = performance.now();
      const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      return { text: textOf(res), ms: performance.now() - t0, isError: res.isError === true };
    };

    const nav = await call("browser_navigate", { url: `http://127.0.0.1:${web.port}/` });
    expect(nav.isError, nav.text).toBe(false);
    expect(nav.ms).toBeLessThan(20_000);
    const click = await call("browser_click", { target: "#go", element: "Quote button" });
    expect(click.isError, click.text).toBe(false);
    expect(click.ms).toBeLessThan(15_000);
    const out = await call("browser_evaluate", { function: "() => document.getElementById('out').textContent" });
    expect(out.text).toContain("done");
  }, 90_000);
});
