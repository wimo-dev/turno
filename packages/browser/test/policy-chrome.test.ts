import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, popupConfig, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The policy's domain check against a real Google Chrome, through the built server, in one
 * launch. One local HTTP server answers on two host names: `localhost` is allowed and
 * `127.0.0.1` is not, so no network is needed. The server also gets upstream's
 * `--allowed-origins` with both: its routes let those origins through, and the policy's route
 * must still run before them.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
let server: Server | undefined;
let transport: StdioClientTransport | undefined;
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await transport?.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(() => r(undefined)) : r(undefined)));
  sb.cleanup();
});

/** Every request the server saw, as `host path`. */
const seen: string[] = [];

async function site(): Promise<number> {
  seen.length = 0;
  server = createServer((req, res) => {
    const port = (server!.address() as AddressInfo).port;
    seen.push(`${(req.headers.host ?? "").split(":")[0]} ${req.url}`);
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/landed` });
      res.end();
      return;
    }
    if (req.url === "/bounce" || req.url === "/middle") {
      const host = req.url === "/bounce" ? "127.0.0.1" : "localhost";
      res.writeHead(302, { location: `http://${host}:${port}${req.url === "/bounce" ? "/middle" : "/back"}` });
      res.end();
      return;
    }
    if (req.url === "/landed") {
      // Never finishes loading: the tab is taken back before this page's DOMContentLoaded, so
      // the call that navigated must not wait for one.
      res.writeHead(200, { "content-type": "text/html" });
      res.write("<!doctype html><title>landed</title>");
      return;
    }
    if (req.url === "/app.js") {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=3600" });
      res.end("window.app = 1;");
      return;
    }
    if (req.url === "/cached") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<!doctype html><title>cached</title><script src="/app.js"></script>');
      return;
    }
    if (req.url === "/worker.js" || req.url === "/sw.js") {
      const what = req.url === "/sw.js" ? "sw" : "worker";
      const go = `fetch("http://127.0.0.1:${port}/c/${what}").catch(() => {})`;
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(what === "sw" ? `self.addEventListener("install", (e) => e.waitUntil(${go}));` : `${go};`);
      return;
    }
    if (req.url === "/canary") {
      // A page of an allowed host reaches the other host in every way but a page of its own.
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>canary</title>
<iframe src="http://127.0.0.1:${port}/c/frame"></iframe>
<button id="pop" onclick="window.open('http://127.0.0.1:${port}/c/popup')">pop</button>
<script>
fetch("http://127.0.0.1:${port}/c/fetch").catch(() => {});
new WebSocket("ws://127.0.0.1:${port}/c/ws");
new Worker("/worker.js");
navigator.serviceWorker.register("/sw.js");
</script>`);
      return;
    }
    if (req.url === "/pixel.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>shop</title>
<img src="http://127.0.0.1:${port}/pixel.svg" alt="pixel">
<a id="out" href="http://127.0.0.1:${port}/linked">out</a>
<button id="pop" onclick="window.open('http://127.0.0.1:${port}/popup')">pop</button>`);
  });
  server.on("upgrade", (req, socket) => {
    seen.push(`${(req.headers.host ?? "").split(":")[0]} ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

/** A server for identity "shop" with allowedDomains `localhost:*`, and other `settings`. */
async function shop(args: string[] = [], settings: Record<string, unknown> = {}): Promise<Client> {
  writeIdentitySettings("shop", { policy: { allowedDomains: ["localhost:*"] }, ...settings }, sb.env);
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "shop", "--headless", ...args],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  const client = new Client({ name: "policy-chrome", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

describe.skipIf(reason)(`policy domain check in Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("opens allowed pages, refuses every other main-frame navigation, and loads subresources", async () => {
    const port = await site();
    writeIdentitySettings(
      "shop",
      { policy: { allowedDomains: ["localhost:*"], disabled: ["captcha", "evaluate"] } },
      sb.env,
    );
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        bin,
        "--identity",
        "shop",
        "--headless",
        "--allowed-origins",
        `http://localhost:${port};http://127.0.0.1:${port}`,
      ],
      env: sb.env as Record<string, string>,
      cwd: sb.home,
      stderr: "pipe",
    });
    const client = new Client({ name: "policy-chrome", version: "0.0.0" });
    await client.connect(transport);

    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const gone of ["browser_evaluate", "browser_run_code_unsafe", "browser_route"])
      expect(names, gone).not.toContain(gone);

    const home = `http://localhost:${port}/`;
    const blocked = (res: { text: string; error: boolean }) => {
      expect(res.error, res.text).toBe(true);
      expect(res.text).toContain("blocked by the policy");
      expect(res.text).toContain(`127.0.0.1:${port}`);
      expect(res.text).toContain("localhost:*");
    };

    // Allowed, and its image from the other host loads: subresources are not checked.
    const open = await call(client, "browser_navigate", { url: home });
    expect(open.error, open.text).toBe(false);
    expect(seen).toContain("127.0.0.1 /pixel.svg");

    blocked(await call(client, "browser_navigate", { url: `http://127.0.0.1:${port}/direct` }));
    // The redirect before the link, on a tab with no take-back in flight: the hop's page never
    // loads, so this call returns only if taking the tab back gives it a page that does.
    blocked(await call(client, "browser_navigate", { url: `${home}redirect` }));
    blocked(await call(client, "browser_click", { element: "out link", target: "#out" }));
    blocked(await call(client, "browser_click", { element: "pop button", target: "#pop" }));

    // The route stopped the link, the direct navigation and the popup before they left Chrome,
    // though --allowed-origins lets that origin through; the redirect hop reached the other host
    // (Playwright does not route it) and was taken back.
    expect(seen.filter((s) => s.startsWith("127.0.0.1 /") && !/pixel.svg|favicon/.test(s))).toEqual([
      "127.0.0.1 /landed",
    ]);
    const tabs = await call(client, "browser_tabs", { action: "list" });
    expect(tabs.error, tabs.text).toBe(false);
    expect(tabs.text).not.toContain(`127.0.0.1:${port}`);
    expect(tabs.text).toContain(home);
  }, 90_000);
  it("keeps Chrome's HTTP cache: a script loads from the network once", async () => {
    const port = await site();
    const client = await shop();
    for (const path of ["/cached", "/cached"]) {
      const open = await call(client, "browser_navigate", { url: `http://localhost:${port}${path}` });
      expect(open.error, open.text).toBe(false);
    }
    expect(seen.filter((s) => s.endsWith(" /app.js"))).toEqual(["localhost /app.js"]);
  }, 60_000);

  it("blocks only a page of a host it does not allow, not what a page loads or starts", async () => {
    const port = await site();
    const client = await shop(popupConfig(sb.home));
    const open = await call(client, "browser_navigate", { url: `http://localhost:${port}/canary` });
    expect(open.error, open.text).toBe(false);
    const pop = await call(client, "browser_click", { element: "pop button", target: "#pop" });
    expect(pop.error, pop.text).toBe(true);
    expect(pop.text).toContain("blocked by the policy");
    // A fetch, a WebSocket, a worker's and a service worker's fetch, and a cross-site frame go out.
    const reached = ["fetch", "ws", "worker", "sw", "frame"].map((p) => `127.0.0.1 /c/${p}`);
    await expect.poll(() => reached.filter((r) => !seen.includes(r)), { timeout: 15_000 }).toEqual([]);
    expect(seen).not.toContain("127.0.0.1 /c/popup");
    // The tab's own page, typed and through a redirect (whose hop reaches the host and is taken back).
    for (const url of [`http://127.0.0.1:${port}/direct`, `http://localhost:${port}/redirect`]) {
      const res = await call(client, "browser_navigate", { url });
      expect([res.error, res.text.includes("blocked by the policy")], res.text).toEqual([true, true]);
    }
    expect(seen).not.toContain("127.0.0.1 /direct");
    const tabs = await call(client, "browser_tabs", { action: "list" });
    expect(tabs.text).not.toContain(`127.0.0.1:${port}`);
  }, 90_000);

  it("judges a redirect by its first request, as the route does, and takes back a tab it ends on", async () => {
    const port = await site();
    const runs: Record<string, unknown[]> = {};
    for (const [name, args] of [
      ["route", ["--allowed-origins", `http://localhost:${port};http://127.0.0.1:${port}`]],
      ["fetch", []],
    ] as const) {
      const client = await shop([...args]);
      seen.length = 0;
      // Allowed, refused, allowed: it ends on an allowed page, with no violation.
      const back = await call(client, "browser_navigate", { url: `http://localhost:${port}/bounce` });
      // Ends on a refused host: the hop reaches it, and the tab is taken back.
      const landed = await call(client, "browser_navigate", { url: `http://localhost:${port}/redirect` });
      const tabs = await call(client, "browser_tabs", { action: "list" });
      runs[name] = [
        back.error,
        back.text.includes("blocked by the policy"),
        back.text.includes(`localhost:${port}/back`),
        landed.error,
        landed.text.includes("blocked by the policy"),
        tabs.text.includes(`127.0.0.1:${port}`),
        seen.filter((s) => s.startsWith("127.0.0.1 /") && !/pixel.svg|favicon/.test(s)),
      ];
      await transport?.close().catch(() => {});
      await stopSandboxProcesses(sb.home);
    }
    expect(runs.fetch).toEqual(runs.route);
    expect(runs.route).toEqual([false, false, true, true, true, false, ["127.0.0.1 /middle", "127.0.0.1 /landed"]]);
  }, 120_000);

  it("takes no slot of a pace for a page it refuses", async () => {
    const port = await site();
    const pace = { budgets: [{ match: "127.0.0.1:*", limit: 1, window: "1h" }] };
    const client = await shop([], { pace });
    const open = await call(client, "browser_navigate", { url: `http://localhost:${port}/` });
    expect(open.error, open.text).toBe(false);
    // With a slot taken by the first, the second would wait for the pace instead.
    for (const path of ["/direct", "/again"]) {
      const res = await call(client, "browser_navigate", { url: `http://127.0.0.1:${port}${path}` });
      expect([res.error, res.text.includes("blocked by the policy"), res.text.includes("PACE_")], res.text).toEqual([
        true,
        true,
        false,
      ]);
    }
  }, 60_000);
});
