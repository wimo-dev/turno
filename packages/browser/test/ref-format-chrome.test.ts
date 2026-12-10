import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The form of a snapshot ref, as the docs give it (actions.mdx): `e12` on the first page a tab
 * loads, `f<n>e12` once the tab has gone on to another page and in an iframe, and a ref kept
 * from an earlier page fails instead of acting on the new page.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
let server: Server | undefined;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(() => r(undefined)) : r(undefined)));
  sb.cleanup();
});

const PAGES: Record<string, string> = {
  "/a": `<title>A</title><button>One</button>`,
  "/b": `<title>B</title><button onclick="document.title='clicked'">Two</button><iframe src="/c"></iframe>`,
  "/c": `<title>C</title><button>Three</button>`,
};

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

const refOf = (snapshot: string, name: string) =>
  new RegExp(`button "${name}" \\[ref=([^\\]]+)\\]`).exec(snapshot)?.[1];

describe.skipIf(reason)("snapshot refs with a real Chrome", () => {
  it("are e12 on a tab's first page, f<n>e12 after it moves on and in an iframe, and an old one fails", async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html>${PAGES[req.url ?? ""] ?? "<title>none</title>"}`);
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    addIdentity("refs", sb.env);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--identity", "refs", "--headless"],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    running.push(transport);
    const client = new Client({ name: "ref-format", version: "0.0.0" }, { capabilities: {} });
    await client.connect(transport);

    await call(client, "browser_navigate", { url: `${url}/a` });
    const first = refOf((await call(client, "browser_snapshot")).text, "One");
    expect(first).toMatch(/^e\d+$/);

    await call(client, "browser_navigate", { url: `${url}/b` });
    const snap = (await call(client, "browser_snapshot")).text;
    const two = refOf(snap, "Two");
    const three = refOf(snap, "Three");
    expect(two).toMatch(/^f\d+e\d+$/);
    expect(three).toMatch(/^f\d+e\d+$/);
    expect(three!.split("e")[0]).not.toBe(two!.split("e")[0]);
    // Every ref of the snapshot has the documented form.
    for (const [, ref] of snap.matchAll(/\[ref=([^\]]+)\]/g)) expect(ref).toMatch(/^(f\d+)?e\d+$/);

    const stale = await call(client, "browser_click", { element: "One", target: first });
    expect(stale.error, stale.text).toBe(true);
    const clicked = await call(client, "browser_click", { element: "Two", target: two });
    expect(clicked.error, clicked.text).toBe(false);
    expect(clicked.text).toContain("clicked");
  }, 90_000);
});
