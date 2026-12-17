import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { SESSION_ENDED_METHOD, SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { sandbox } from "./helpers/sandbox.js";

/** browser_route_rewrite on a real Google Chrome, through the server dist/, against a local site. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const PAGES: Record<string, string> = {
  "/send": `<script>fetch("/api/a", { method: "POST", body: "x" })</script>`,
  "/sendc": `<script>fetch("/x/c")</script>`,
  "/login": `<form method="post" action="/api/login"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
};

describe.skipIf(reason !== undefined)(reason ? `route rewrite (skipped: ${reason})` : "route rewrite", () => {
  it("rewrites in the same site behind the pace, and keeps the route guards of a route with a body", async () => {
    const [sb, seen] = [sandbox(), [] as { at: number; path: string }[]];
    fakeSecretStore(sb);
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (/^\/(api|x)\//.test(path)) seen.push({ at: Date.now(), path });
      req.resume().on("end", () => res.writeHead(200, { "content-type": "text/html" }).end(PAGES[path] ?? "ok"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    addIdentity("rw", sb.env);
    const pace = { budgets: [{ match: "127.0.0.1:*/api/*", limit: 1, window: "3s" }] };
    writeIdentitySettings("rw", { pace }, sb.env);
    const other = base.replace("127.0.0.1", "localhost");
    const entry = { urls: [`${base}/login`, `${other}/login`], username: "rw@example.com", password: "Rewr1te-pa55" };
    await vaultAdd("rw", "local", entry, { env: sb.env });
    vaultSetSubmit("rw", "confirm", { env: sb.env });
    const [args, env] = [[bin, "--identity", "rw", "--headless"], sb.env as Record<string, string>];
    const transport = new StdioClientTransport({ command: process.execPath, args, env, cwd: sb.home });
    const client = new Client({ name: "route-rewrite-chrome", version: "0.0.0" });
    onTestFinished(async () => {
      await client.close();
      await stopSandboxProcesses(sb.home);
      await new Promise((resolve) => server.close(resolve));
      sb.cleanup();
    });
    await client.connect(transport);
    const call = async (name: string, a: Record<string, unknown> = {}, _meta?: Record<string, string>) => {
      const res = await client.callTool({ name, arguments: a, ...(_meta ? { _meta } : {}) }, undefined, {
        timeout: 120_000,
      });
      return `${res.isError ? "error: " : ""}${(res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n")}`;
    };
    const rewrite = (pattern: string, url: string) => call("browser_route_rewrite", { pattern, request: { url } });

    expect(await rewrite(`${base}/api/*`, "http://localhost/api/b")).toMatch(/another site .*Nothing was added/);
    expect(await rewrite("**/api/*", base.replace("//", "//u:p@"))).toMatch(/no user name or password/);
    expect(await rewrite("**/api/*", "http://exa mple.com/x")).toMatch(/must be an http\(s\) address/);
    expect(await rewrite("**/api/a", `${base}/api/b`)).not.toMatch(/^error/);
    for (const _ of [1, 2]) await call("browser_navigate", { url: `${base}/send` });
    await expect.poll(() => seen.map((s) => s.path), { timeout: 15_000 }).toEqual(["/api/b", "/api/b"]);
    expect(seen[1]!.at - seen[0]!.at).toBeGreaterThanOrEqual(2_500);
    await call("browser_navigate", { url: `${base}/login` });
    expect(await call("browser_login", { site: "local" })).toMatch(/while a route .* is active \(\*\*\/api\/a\)/);
    await call("browser_unroute", { pattern: "**/api/a" });
    await call("browser_navigate", { url: `${base}/send` });
    await expect.poll(() => seen.at(2)?.path, { timeout: 15_000 }).toBe("/api/a");
    await call("browser_navigate", { url: `${other}/login` });
    expect(await call("browser_login", { site: "local" })).not.toMatch(/^error/);
    expect(await rewrite(`${other}/api/login`, `${other}/api/b`)).toMatch(/a value from the vault .*Nothing was added/);
    // A session's rules end with it: on shared tabs they would go on rewriting the others' requests.
    const A = { [SESSION_META_KEY]: "aaaaaaaa-1111-4111-8111-111111111111" };
    await call("browser_navigate", { url: `${base}/blank` });
    const toD = { pattern: `${base}/x/c`, request: { url: `${base}/x/d` } };
    expect(await call("browser_route_rewrite", toD, A)).not.toMatch(/^error/);
    await client.notification({ method: SESSION_ENDED_METHOD, params: { session: A[SESSION_META_KEY] } } as never);
    const last = async () => (await call("browser_navigate", { url: `${base}/sendc` }), seen.at(-1)?.path);
    await expect.poll(last, { timeout: 30_000 }).toBe("/x/c");
  }, 120_000);
});
