import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { type HealthContext, clearHealth, readHealth, runHealthCheck, writeHealth } from "../src/health.js";
import { addIdentity } from "../src/identities.js";
import { chromeEnv, writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { readRuntimeLock } from "../src/runtime-lock.js";
import { chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The session health check against a real Chrome: the text form finds a proof the page renders
 * late even when a hidden copy of the same words comes first, and a NEEDS_AUTH never refuses the
 * sign-in that repairs it, while every other call waits for a check that passes.
 */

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

/**
 * The test site. Every page starts with a hidden menu holding a link and a heading with the
 * proof. `/late`, `/shadow` and `/upper` render the visible proof once a slow fetch answers (in an
 * open shadow root, or in capitals with extra spaces). `/hidden`, `/sentence`, `/footer`,
 * `/button`, `/label` and `/rolelink` are signed out. `/account` shows the proof once `/session`
 * took the right password (or once `signIn()` signed everyone in, as a person in the window
 * would), and sends a signed-out visitor to `/login`; `/open` always shows it.
 */
async function site(): Promise<{ url: string; signIn(): void; close(): Promise<void> }> {
  const menu = `<nav hidden><a href="/settings">${PROOF}</a><h2>${PROOF}</h2></nav>`;
  const later = (render: string) =>
    `<title>App</title>${menu}<main id="app">Loading</main><script>fetch("/me").then((r) => r.text()).then((t) => { ${render} });</script>`;
  const signedOut = (body: string) => `<title>App</title>${menu}<h1>Sign in</h1>${body}`;
  let everyone = false;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const html = (body: string) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
    const signedIn = everyone || (req.headers.cookie ?? "").includes("s=1");
    if (path === "/me") setTimeout(() => res.end(PROOF), 1_500);
    else if (path === "/late") html(later(`app.innerHTML = "<h1>" + t + "</h1>";`));
    else if (path === "/shadow")
      html(later(`app.attachShadow({ mode: "open" }).innerHTML = "<h2>" + t + "</h2>"; app.firstChild.remove();`));
    else if (path === "/upper") html(later(`app.innerHTML = "<h1>" + t.toUpperCase().replace(" ", "   ") + "</h1>";`));
    else if (path === "/hidden") html(signedOut(""));
    else if (path === "/sentence") html(signedOut(`<p>Sign in to see your ${PROOF}</p>`));
    else if (path === "/footer") html(signedOut(`<footer><a href="/settings">${PROOF}</a></footer>`));
    else if (path === "/button") html(signedOut(`<button>${PROOF}</button>`));
    else if (path === "/label") html(signedOut(`<label>${PROOF} <input></label>`));
    else if (path === "/rolelink") html(signedOut(`<span role="link">${PROOF}</span>`));
    else if (path === "/login")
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
    } else if (path === "/open") html(`<h1>${PROOF}</h1>`);
    else html("<title>Hi</title><p>Hi</p>");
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

async function start(id: string, flags: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", ...flags],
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
async function signedOut(id: string, url: string, healthUrl = `${url}/account`): Promise<void> {
  addIdentity(id, sb.env);
  writeIdentitySettings(id, { health: { url: healthUrl, text: PROOF } }, sb.env);
  await vaultAdd(id, "local", { urls: [`${url}/login`], username: USERNAME, password: PASSWORD }, { env: sb.env });
  await vaultAdd(id, "wrong", { urls: [`${url}/login`], username: USERNAME, password: "not-it" }, { env: sb.env });
}

/** The last result on disk as an earlier server left it: a NEEDS_AUTH, `ageMs` old. */
function staleNeedsAuth(id: string, healthUrl: string, ageMs = 0): string {
  const checkedAt = new Date(Date.now() - ageMs).toISOString();
  writeHealth(id, sb.env, {
    status: "needs_auth",
    url: healthUrl,
    checkedAt,
    detail: `the page did not show "${PROOF}"`,
  });
  return checkedAt;
}

const lockFreed = (id: string) => waitFor(() => readRuntimeLock(id, sb.env) === undefined, 15_000);

describe.skipIf(reason !== undefined)(
  reason ? `session health on real Chrome (skipped: ${reason})` : "session health on real Chrome",
  () => {
    it("passes a proof rendered late after hidden copies, and still fails a signed-out page", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(sb.env) });
      onTestFinished(() => browser.close());
      const context = (await browser.newContext()) as unknown as HealthContext;
      const pages = ["/late", "/shadow", "/upper", "/hidden", "/sentence", "/footer", "/button", "/label", "/rolelink"];
      const seen: Record<string, string> = {};
      for (const path of pages)
        seen[path] = (
          await runHealthCheck(context, { url: `${web.url}${path}`, text: PROOF }, { waitMs: 4_000 })
        ).status;
      expect(seen).toEqual({
        "/late": "ok",
        "/shadow": "ok",
        "/upper": "ok",
        // As before: a hidden copy, the words in a sentence, a link, a button, a label.
        "/hidden": "needs_auth",
        "/sentence": "needs_auth",
        "/footer": "needs_auth",
        "/button": "needs_auth",
        "/label": "needs_auth",
        "/rolelink": "needs_auth",
      });
    }, 120_000);

    it("lets browser_login repair a NEEDS_AUTH, and refuses every other call until a check passes", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await signedOut("gate", web.url);
      // With "sharing": "session", browser_close closes Chrome, so the last call launches anew.
      const client = await start("gate", ["--sharing", "session"]);
      const s = steps(client);
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      // Within the hold of the server's own NEEDS_AUTH, and not held by it; it fails on its own.
      const t0 = Date.now();
      await s.run("browser_login", { site: "nosuch" });
      expect(Date.now() - t0, "browser_login waited for the hold").toBeLessThan(30_000);
      await s.run("browser_navigate", { url: `${web.url}/account` });
      // Submitted, but the check after it still finds the page signed out.
      await s.run("browser_login", { site: "wrong" });
      const wrong = readHealth("gate", sb.env)!;
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      // Measured or throttled, a call is still refused.
      expect((await s.run("browser_snapshot", { _meta: { metrics: true } })).text).not.toContain("### CPU");
      await s.run("browser_emulate_media", { _meta: { cpuRate: 2 } });
      // Nothing submitted: nothing is checked, and the browser stays closed to other calls.
      vaultSetSubmit("gate", "confirm", { env: sb.env });
      const confirm = await s.run("browser_login", { site: "local" });
      expect(confirm.text).toContain("Nothing was submitted");
      expect(readHealth("gate", sb.env)).toEqual(wrong);
      vaultSetSubmit("gate", "auto", { env: sb.env });
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      await s.run("browser_login", { site: "local" });
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      await s.run("browser_close");
      expect(await lockFreed("gate")).toBe(true);
      // Still within the hold of the NEEDS_AUTH the wrong password left: the pass ended it.
      expect(Date.now() - Date.parse(wrong.checkedAt)).toBeLessThan(HOLD_MS);
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      expect(s.outcomes(), s.rows.join("\n")).toEqual([
        "NEEDS_AUTH",
        "error",
        "NEEDS_AUTH",
        "ok",
        "NEEDS_AUTH",
        "NEEDS_AUTH",
        "NEEDS_AUTH",
        "ok",
        "NEEDS_AUTH",
        "ok",
        "ok",
        "ok",
        "ok",
      ]);
      expect(readHealth("gate", sb.env)).toMatchObject({ status: "ok", url: `${web.url}/account` });
    }, 240_000);

    it("refuses a call sent while browser_login launches, and never browser_login, in either order", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      const seen: Record<string, string>[] = [];
      for (const loginFirst of [true, false]) {
        const id = loginFirst ? "login-first" : "navigate-first";
        await signedOut(id, web.url);
        const client = await start(id);
        const login = () => call(client, "browser_login", { site: "local" });
        const navigate = () => call(client, "browser_navigate", { url: `${web.url}/hi` });
        // The second call goes once Chrome runs, while the first call's launch checks the page.
        const first = loginFirst ? login() : navigate();
        expect(await waitFor(() => readRuntimeLock(id, sb.env) !== undefined, 30_000)).toBe(true);
        const second = loginFirst ? navigate() : login();
        const [l, n] = loginFirst ? [await first, await second] : [await second, await first];
        seen.push({ id, login: outcome(l), navigate: outcome(n), health: readHealth(id, sb.env)?.status ?? "none" });
      }
      expect(seen).toEqual([
        { id: "login-first", login: "ok", navigate: "NEEDS_AUTH", health: "ok" },
        { id: "navigate-first", login: "ok", navigate: "NEEDS_AUTH", health: "ok" },
      ]);
    }, 180_000);

    it("checks again after a sign-in when the last result was NEEDS_AUTH, without closing an agent tab", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("tabs", sb.env);
      await vaultAdd(
        "tabs",
        "local",
        { urls: [`${web.url}/login`], username: USERNAME, password: PASSWORD },
        {
          env: sb.env,
        },
      );
      const client = await start("tabs", ["--max-tabs", "2", "--sharing", "session"]);
      expect((await call(client, "browser_navigate", { url: `${web.url}/hi` })).error).toBe(false);
      expect((await call(client, "browser_tabs", { action: "new" })).error).toBe(false);
      expect((await call(client, "browser_navigate", { url: `${web.url}/login` })).error).toBe(false);
      // A check set now, and the NEEDS_AUTH an earlier server left.
      writeIdentitySettings("tabs", { health: { url: `${web.url}/account`, text: PROOF } }, sb.env);
      const stale = staleNeedsAuth("tabs", `${web.url}/account`);
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(false);
      const health = readHealth("tabs", sb.env);
      expect(health).toMatchObject({ status: "ok", url: `${web.url}/account` });
      expect(health!.checkedAt > stale).toBe(true);
      const tabs = await call(client, "browser_tabs", { action: "list" });
      expect(tabs.text, tabs.text).toContain(`${web.url}/hi`);
      expect(`${login.text}\n${tabs.text}`).not.toMatch(/closed the least recently used tab/);
      // A new server's call is not refused either.
      await client.close();
      expect(await lockFreed("tabs")).toBe(true);
      const next = await call(await start("tabs"), "browser_navigate", { url: `${web.url}/hi` });
      expect(next.error, next.text).toBe(false);
    }, 120_000);

    it("checks again on a new launch instead of trusting a NEEDS_AUTH result on disk", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await signedOut("relaunch", web.url, `${web.url}/open`);
      const stale = staleNeedsAuth("relaunch", `${web.url}/open`);
      const client = await start("relaunch");
      const res = await call(client, "browser_navigate", { url: `${web.url}/hi` });
      expect(res.error, res.text).toBe(false);
      const health = readHealth("relaunch", sb.env);
      expect(health).toMatchObject({ status: "ok", url: `${web.url}/open` });
      expect(health!.checkedAt > stale).toBe(true);
    }, 120_000);

    it("checks again when browser_login comes first on a signed-in session with an old NEEDS_AUTH", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await signedOut("old", web.url, `${web.url}/open`);
      staleNeedsAuth("old", `${web.url}/open`, 10 * 60_000);
      const s = steps(await start("old"));
      // A blank page: browser_login has nothing to fill. Its launch checked again.
      await s.run("browser_login", { site: "local" });
      expect(readHealth("old", sb.env)).toMatchObject({ status: "ok" });
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      await s.run("browser_snapshot");
      await s.run("browser_close");
      await s.run("browser_tabs", { action: "list" });
      expect(s.outcomes(), s.rows.join("\n")).toEqual(["error", "ok", "ok", "ok", "ok"]);
      expect(readHealth("old", sb.env)).toMatchObject({ status: "ok" });
    }, 120_000);

    it("lets browser_close end a browser that waits for a sign-in, so a sign-in outside the server works", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await signedOut("close", web.url);
      const s = steps(await start("close"));
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      await s.run("browser_login", { site: "wrong" });
      await s.run("browser_close");
      // The profile is free for `turno browser login`.
      expect(await lockFreed("close")).toBe(true);
      // Within the hold: refused without a launch.
      await s.run("browser_tabs", { action: "list" });
      // The person signed in outside the server, which clears health.json: the hold ends.
      web.signIn();
      clearHealth("close", sb.env);
      await s.run("browser_navigate", { url: `${web.url}/hi` });
      expect(s.outcomes(), s.rows.join("\n")).toEqual(["NEEDS_AUTH", "ok", "ok", "NEEDS_AUTH", "ok"]);
      expect(readHealth("close", sb.env)).toMatchObject({ status: "ok" });
    }, 120_000);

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
