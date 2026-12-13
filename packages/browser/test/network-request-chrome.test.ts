import { readFileSync, readdirSync } from "node:fs";
import { type Server, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_network_request` for a part of a response the request does not have: still waiting
 * for its answer, or failed. Against a real Google Chrome (headless), through the built server.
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

async function start(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "net", "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "network-request", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

/** Every file named `name` the server wrote under the sandbox's home (its workspace). */
function written(name: string): string[] {
  return readdirSync(sb.home, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name === name)
    .map((d) => join(d.parentPath, d.name));
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, isError: res.isError === true };
}

/** `/held` answers only once the test releases it; `/gone` drops the connection without an answer. */
async function site() {
  let held: ServerResponse | undefined;
  const server: Server = createServer((req, res) => {
    if (req.url === "/held") {
      held = res;
      return;
    }
    if (req.url === "/gone") {
      req.socket.destroy();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(`<title>Orders</title><p>Orders</p><script>
      fetch("/held").then((r) => r.text()).then(() => document.body.append("held answered"));
      fetch("/gone").catch(() => document.body.append("gone failed"));
    </script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    release: () => {
      held?.setHeader("content-type", "application/json");
      held?.end('{"orders":3}');
    },
    close: () =>
      new Promise<void>((r) => {
        held?.destroy();
        server.close(() => r());
      }),
  };
}

describe.skipIf(reason !== undefined)("browser_network_request on a real Chrome", () => {
  it("says a request has no response yet, or failed, instead of an empty result, and reads it once it answered", async () => {
    const web = await site();
    onTestFinished(() => web.close());
    const client = await start();
    await call(client, "browser_navigate", { url: `${web.url}/` });
    await call(client, "browser_wait_for", { text: "gone failed" });
    const list = (await call(client, "browser_network_requests", { static: true })).text;
    const held = Number(/(\d+)\. \[GET\] [^\n]*\/held/.exec(list)?.[1]);
    const gone = Number(/(\d+)\. \[GET\] [^\n]*\/gone/.exec(list)?.[1]);
    expect(held, list).toBeGreaterThan(0);
    expect(gone, list).toBeGreaterThan(0);

    const body = await call(client, "browser_network_request", { index: held, part: "response-body" });
    expect(body.isError, body.text).toBe(true);
    expect(body.text).toContain(
      `No response has arrived for request #${held} yet, so there is no response body to return.`,
    );
    expect(body.text).toContain("browser_wait_for");
    const headers = await call(client, "browser_network_request", { index: held, part: "response-headers" });
    expect(headers.isError, headers.text).toBe(true);
    expect(headers.text).toContain("so there are no response headers to return.");
    const saved = await call(client, "browser_network_request", {
      index: held,
      part: "response-body",
      filename: "held.json",
    });
    expect(saved.isError, saved.text).toBe(true);
    expect(saved.text).toContain("no response body to save");
    expect(written("held.json")).toEqual([]);

    const failed = await call(client, "browser_network_request", { index: gone, part: "response-body" });
    expect(failed.isError, failed.text).toBe(true);
    expect(failed.text).toMatch(new RegExp(`Request #${gone} failed \\(net::ERR_\\w+\\) and got no response`));

    // The whole request needs no response: its details come back while it waits.
    const details = await call(client, "browser_network_request", { index: held });
    expect(details.isError, details.text).toBe(false);
    expect(details.text).toContain(`#${held} [GET]`);

    web.release();
    await call(client, "browser_wait_for", { text: "held answered" });
    const answered = await call(client, "browser_network_request", { index: held, part: "response-body" });
    expect(answered.isError, answered.text).toBe(false);
    expect(answered.text).toContain('{"orders":3}');
    const file = await call(client, "browser_network_request", {
      index: held,
      part: "response-body",
      filename: "held.json",
    });
    expect(file.isError, file.text).toBe(false);
    const files = written("held.json");
    expect(files).toHaveLength(1);
    expect(readFileSync(files[0]!, "utf8")).toBe('{"orders":3}');
  }, 120_000);
});
