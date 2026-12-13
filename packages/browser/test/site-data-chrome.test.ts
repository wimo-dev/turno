import { execFile } from "node:child_process";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The origins where a script of the agent ran, kept with the identity across servers, and
 * `clear-site`, against a real Google Chrome through the built server and CLI. The site's
 * own page registers its service worker on every load, as sites do, so a worker being there says
 * nothing about the agent: only the kept origin does.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const cli = join(pkg, "dist", "cli", "main.js");
const reason = chromeUnavailable();

const USERNAME = "alice.vault@example.com";
const PASSWORD = "Pa55-w0rd-for-tests";

let sb: Sandbox;
const running: StdioClientTransport[] = [];
beforeEach(() => {
  sb = sandbox();
  fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

async function start(id: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "site-data", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

/** Stops the identity's server and its Chrome, so the profile is free. */
async function stop(): Promise<void> {
  await running.pop()?.close();
  await stopSandboxProcesses(sb.home);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

/** The CLI, without blocking this process (the test's site answers from it). */
function tb(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...(sb.env as Record<string, string>), TURNO_NO_INPUT: "1" }, timeout: 90_000 },
      (err, stdout, stderr) =>
        resolve({
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
  });
}

/**
 * A site whose sign-in page sets a cookie and registers the site's own service worker on every
 * load; `/agent-sw.js` is the worker an agent's script registers, under `/agent/`.
 */
async function site(): Promise<{ url: string; close(): Promise<void> }> {
  const pages: Record<string, [string, string]> = {
    "/login": [
      "text/html",
      `<title>Sign in</title><script src="/site.js"></script><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button></form>`,
    ],
    "/site.js": ["text/javascript", `navigator.serviceWorker.register("/sw.js");`],
    "/sw.js": ["text/javascript", `self.addEventListener("fetch", () => {});`],
    "/agent-sw.js": ["text/javascript", `self.addEventListener("fetch", () => {});`],
    "/other": ["text/html", "<title>Other</title><p>Other</p>"],
  };
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const page = pages[path];
    if (!page) {
      res.writeHead(404).end();
      return;
    }
    if (path === "/login") res.setHeader("set-cookie", "kept=1; Path=/");
    res.writeHead(200, { "content-type": `${page[0]}; charset=utf-8` }).end(page[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const SCOPES =
  "async () => (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname).sort().join(' ')";

describe.skipIf(reason !== undefined)(
  reason
    ? `origins kept across servers on real Chrome (skipped: ${reason})`
    : "origins kept across servers on real Chrome",
  () => {
    it("refuses an origin a script ran on after a restart, and clear-site clears it except its cookies", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const origin = web.url;
      addIdentity("kept", sb.env);
      await vaultAdd(
        "kept",
        "local",
        { urls: [`${origin}/login`], username: USERNAME, password: PASSWORD },
        { env: sb.env },
      );
      vaultSetSubmit("kept", "confirm", { env: sb.env });

      // A script of the agent leaves a service worker and a storage item on the site.
      let client = await start("kept");
      await call(client, "browser_navigate", { url: `${origin}/login` });
      const left = await call(client, "browser_evaluate", {
        function: `async () => { await navigator.serviceWorker.register("/agent-sw.js", { scope: "/agent/" });
          localStorage.setItem("left", "1"); return "left"; }`,
      });
      expect(left.text).toContain("left");
      await stop();

      // A new server: the worker is still there, and the origin is still refused.
      client = await start("kept");
      await call(client, "browser_navigate", { url: `${origin}/login` });
      const refused = await call(client, "browser_login", { site: "local" });
      expect(refused.error, refused.text).toBe(true);
      expect(refused.text).toContain(`ran on ${origin}, in this server or an earlier one of this identity`);
      expect(refused.text).toContain(`turno-browser clear-site kept ${origin}`);
      // Clearing while the server holds the profile is refused.
      const busy = await tb("clear-site", "kept", origin);
      expect(busy.code, busy.stdout).not.toBe(0);
      expect(busy.stderr).toMatch(/stop it first/);
      const before = await call(client, "browser_evaluate", { function: SCOPES });
      expect(before.text).toContain("/agent/");
      await stop();

      const listed = await tb("clear-site", "kept", "--json");
      expect(JSON.parse(listed.stdout)).toMatchObject({ id: "browser:kept", marked: [origin] });
      const cleared = await tb("clear-site", "kept", `${origin}/login`);
      expect(cleared.code, cleared.stderr).toBe(0);
      expect(cleared.stdout).toContain(
        `Cleared the data of ${origin} except its cookies; browser_login fills its pages again.`,
      );
      expect(JSON.parse((await tb("clear-site", "kept", "--json")).stdout).marked).toEqual([]);

      // The site's page registers its own worker again as it loads, and browser_login fills.
      client = await start("kept");
      await call(client, "browser_navigate", { url: `${origin}/login` });
      const filled = await call(client, "browser_login", { site: "local" });
      expect(filled.error, filled.text).toBe(false);
      expect(filled.text).not.toContain(PASSWORD);
      await call(client, "browser_navigate", { url: `${origin}/other` });
      const after = await call(client, "browser_evaluate", {
        function: `async () => [${SCOPES.replace("async () => ", "")}, String(localStorage.getItem("left")), document.cookie].join(" | ")`,
      });
      expect(after.text).toContain("/ | null | kept=1");
      expect(after.text).not.toContain("/agent/");
    }, 240_000);
  },
);
