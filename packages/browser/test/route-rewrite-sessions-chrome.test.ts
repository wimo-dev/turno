import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { SESSION_ENDED_METHOD, SESSION_META_KEY } from "../src/session.js";
import { type IdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { vaultAdd } from "../src/vault.js";
import { chromeUnavailable, popupConfig, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { sandbox } from "./helpers/sandbox.js";

/** browser_route_rewrite across agent sessions on a real Google Chrome, through the server dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const send = (from: string) => `fetch("/api/s?from=${from}", { headers: { "x-from": "${from}" } });`;
const page = (path: string, from: string) =>
  path === "/sw.js"
    ? `self.addEventListener("install", (e) => e.waitUntil(${send("sw").slice(0, -1)}));`
    : path === "/pop"
      ? `<script>${send(`${from}-pop`)}</script>`
      : path === "/p"
        ? `<script>${send(from)}${from === "A" ? ' navigator.serviceWorker.register("/sw.js");' : ""}</script>`
        : path === "/login"
          ? `<form method="post" action="/api/login"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`
          : "ok";

async function start(settings: IdentitySettings) {
  const [sb, seen] = [sandbox(), new Map<string, string>()];
  fakeSecretStore(sb);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname.startsWith("/api/")) seen.set(String(req.headers["x-from"]), url.pathname);
    const type = url.pathname.endsWith(".js") ? "text/javascript" : "text/html";
    res.writeHead(200, { "content-type": type }).end(page(url.pathname, url.searchParams.get("from") ?? ""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  addIdentity("rws", sb.env);
  writeIdentitySettings("rws", settings, sb.env);
  await vaultAdd(
    "rws",
    "local",
    { urls: [`${base}/login`], username: "rs@example.com", password: "Sess1on-pa55" },
    { env: sb.env },
  );
  const [args, env] = [
    [bin, "--identity", "rws", "--headless", ...popupConfig(sb.home)],
    sb.env as Record<string, string>,
  ];
  const client = new Client({ name: "route-rewrite-sessions", version: "0.0.0" });
  onTestFinished(async () => {
    await client.close();
    await stopSandboxProcesses(sb.home);
    await new Promise((resolve) => server.close(resolve));
    sb.cleanup();
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env, cwd: sb.home }));
  const call = async (name: string, a: Record<string, unknown> = {}, session?: string) => {
    const _meta = session ? { [SESSION_META_KEY]: session } : undefined;
    const res = await client.callTool({ name, arguments: a, ...(_meta ? { _meta } : {}) }, undefined, {
      timeout: 120_000,
    });
    return `${res.isError ? "error: " : ""}${(res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n")}`;
  };
  const end = (session: string) => client.notification({ method: SESSION_ENDED_METHOD, params: { session } } as never);
  return { base, seen, call, end };
}

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";

describe.skipIf(reason !== undefined)(reason ? `rewrite sessions (skipped: ${reason})` : "rewrite sessions", () => {
  it("with shared tabs, rewrites only the session's tabs and popups, not another's or a service worker", async () => {
    const { base, seen, call } = await start({ sharing: "tabs" } as IdentitySettings);
    const rule = { pattern: "**/api/s*", request: { url: `${base}/api/rewritten` } };
    expect(await call("browser_route_rewrite", rule, A)).not.toMatch(/^error/);
    for (const s of [A, B]) await call("browser_navigate", { url: `${base}/p?from=${s === A ? "A" : "B"}` }, s);
    // Opened during the session's call, so the popup belongs to the session that holds its opener.
    for (const [s, f] of [
      [A, "A"],
      [B, "B"],
    ] as const)
      await call("browser_evaluate", { function: `() => void window.open("/pop?from=${f}")` }, s);
    const all = ["A", "A-pop", "B", "B-pop", "sw"];
    await expect
      .poll(() => all.map((f) => seen.get(f)), { timeout: 30_000 })
      .toEqual(all.map((f) => (f.startsWith("A") ? "/api/rewritten" : "/api/s")));
    expect(await call("browser_route_list", {}, A)).toMatch(/\*\*\/api\/s\*: url -> .*; 2 rewritten$/m);
    const removed = JSON.parse(await call("browser_unroute", { _meta: { json: true } }, B));
    expect(removed.rewritesRemoved).toBe(0);
  }, 120_000);

  it('with "sharing": "session", a session ended after browser_close leaves no route guard behind', async () => {
    const { base, call, end } = await start({ sharing: "session" } as IdentitySettings);
    const rule = { pattern: "**/api/s*", request: { url: `${base}/api/rewritten` } };
    expect(await call("browser_route_rewrite", rule, A)).not.toMatch(/^error/);
    await call("browser_close", {}, A);
    await end(A);
    await call("browser_navigate", { url: `${base}/login` });
    // Another gate may still refuse (the relaunched context was not watched): by design, not this one.
    await expect
      .poll(() => call("browser_login", { site: "local" }), { timeout: 15_000 })
      .not.toMatch(/while a route added with browser_route is active/);
  }, 120_000);
});
