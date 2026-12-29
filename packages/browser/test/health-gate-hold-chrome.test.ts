import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { readHealth } from "../src/health.js";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const USERNAME = "health.gate@example.com";
const PASSWORD = "He4lth-gate-for-tests";
const PROOF = "Account settings";
const HOLD_MS = 60_000;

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

/** A sign-in page and an account page that a person can open after signing in. */
async function site(): Promise<{ url: string; signIn(): void; close(): Promise<void> }> {
  let everyone = false;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const html = (body: string) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
    const signedIn = everyone || (req.headers.cookie ?? "").includes("s=1");
    if (path === "/login")
      html(
        `<title>Sign in</title><form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button></form>`,
      );
    else if (path === "/session") {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        const ok = new URLSearchParams(body).get("password") === PASSWORD;
        res
          .writeHead(303, { ...(ok ? { "set-cookie": "s=1; Path=/" } : {}), location: ok ? "/account" : "/login" })
          .end();
      });
    } else if (path === "/account") {
      if (signedIn) html(`<h1>${PROOF}</h1>`);
      else res.writeHead(302, { location: "/login" }).end();
    } else html("<title>Hi</title><p>Hi</p>");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        signIn: () => {
          everyone = true;
        },
        close: () => new Promise((r) => server.close(() => r())),
      }),
    ),
  );
}

async function start(id: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "health-gate-chrome", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 150_000 });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

/** How a call ended, as the tables in the tests read it. */
function outcome(r: { text: string; error: boolean }): "NEEDS_AUTH" | "error" | "ok" {
  return /NEEDS_AUTH/.test(r.text) ? "NEEDS_AUTH" : r.error ? "error" : "ok";
}

/** Runs calls in order and keeps how each ended, with the call, for the failure message. */
function steps(client: Client) {
  const rows: string[] = [];
  return {
    rows,
    run: async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(client, name, args);
      rows.push(`${name} ${JSON.stringify(args)}: ${outcome(r)}`);
      return r;
    },
    outcomes: () => rows.map((r) => r.split(": ").at(-1)),
  };
}

/** An identity whose health check is `/account` (signed out until a sign-in), with its vault. */
async function signedOut(id: string, url: string): Promise<void> {
  addIdentity(id, sb.env);
  writeIdentitySettings(id, { health: { url: `${url}/account`, text: PROOF } }, sb.env);
  await vaultAdd(id, "wrong", { urls: [`${url}/login`], username: USERNAME, password: "not-it" }, { env: sb.env });
}

describe.skipIf(reason !== undefined)(
  reason ? `session health on real Chrome (skipped: ${reason})` : "session health on real Chrome",
  () => {
    it("checks again on a call refused once the browser has waited longer than the hold", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await signedOut("wait", web.url);
      const s = steps(await start("wait"));
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      await s.run("browser_login", { site: "wrong" });
      const gate = readHealth("wait", sb.env)!;
      // A person signs in in the window; within the hold the gate does not look.
      web.signIn();
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      expect(readHealth("wait", sb.env)).toEqual(gate);
      await new Promise((r) => setTimeout(r, Math.max(0, Date.parse(gate.checkedAt) + HOLD_MS + 1_000 - Date.now())));
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      expect(s.outcomes(), s.rows.join("\n")).toEqual(["NEEDS_AUTH", "ok", "NEEDS_AUTH", "ok"]);
      expect(readHealth("wait", sb.env)).toMatchObject({ status: "ok" });
    }, 180_000);
  },
);
