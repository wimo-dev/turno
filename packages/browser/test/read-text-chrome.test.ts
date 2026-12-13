import { type Server, createServer, request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { STEP_SCRIPT_NOTICE } from "../src/human-step.js";
import { addIdentity } from "../src/identities.js";
import { liveLink, liveStatus } from "../src/live-client.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_read` with `text: true` on a real Google Chrome, through the server dist/: turno reads
 * the text in the page's isolated world, so a getter the page overrides does not change it, in a
 * frame of another origin too; the vault's values come out masked; no origin counts as one a
 * script of the agent ran on, so a person step shows no notice and `browser_login` fills; and a
 * policy that turns the script tools off leaves it on.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

const USERNAME = "reader.vault@example.com";
const PASSWORD = "Re4d-pa55-for-tests";

/**
 * Makes every element's innerText and textContent lie, in the world the page's scripts run in,
 * and shows what the page itself reads as its title once it loads.
 */
const LIE = `<script>
  Object.defineProperty(HTMLElement.prototype, "innerText", { get() { return "FAKE TEXT"; } });
  Object.defineProperty(Node.prototype, "textContent", { get() { return "FAKE TEXT"; } });
  String.prototype.trim = function () { return "FAKE TEXT"; };
  addEventListener("load", () => { document.title = document.body.innerText; });
</script>`;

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

async function start(id: string, flags: string[] = []): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", ...flags],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "read-text-chrome", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; error: boolean }> {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  expect([USERNAME, PASSWORD].filter((v) => text.includes(v)).length, "vault values in a tool result").toBe(0);
  return { text, error: Boolean(res.isError) };
}

/** The text a `text: true` read returned. */
function read(result: { text: string; error: boolean }): string {
  expect(result.error, result.text).toBe(false);
  const body = /^### Result\n(.*)$/m.exec(result.text)?.[1];
  expect(body, result.text).toBeDefined();
  return JSON.parse(body!) as string;
}

async function until<T>(get: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Opens the live view as the person does and keeps what its event stream sent. */
async function openView(id: string): Promise<{ events(): string; resume(): Promise<void> }> {
  const link = new URL(await liveLink(id, sb.env));
  const port = Number(link.port);
  const cookie = await new Promise<string>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: `/${link.search}`, headers: { host: link.host } }, (res) => {
      res.resume();
      resolve(String(res.headers["set-cookie"]).split(";")[0]!);
    })
      .on("error", reject)
      .end();
  });
  let events = "";
  const stream = request({ host: "127.0.0.1", port, path: "/events", headers: { host: `127.0.0.1:${port}`, cookie } });
  stream.on("response", (res) =>
    res.on("data", (c: Buffer) => {
      events += c.toString("utf8");
    }),
  );
  stream.on("error", () => {});
  stream.end();
  onTestFinished(() => {
    stream.destroy();
  });
  await until(
    () => liveStatus(id, sb.env),
    (s) => (s?.viewers ?? 0) > 0,
  );
  return {
    events: () => events,
    resume: () =>
      new Promise<void>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/resume",
            headers: {
              host: `127.0.0.1:${port}`,
              cookie,
              origin: `http://127.0.0.1:${port}`,
              "x-turno-live": "1",
              "content-type": "application/json",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`resume: ${res.statusCode}`))));
          },
        );
        req.on("error", reject);
        req.end("{}");
      }),
  };
}

/**
 * The test pages: a page whose scripts make innerText lie, with a frame of another origin
 * (localhost against 127.0.0.1) that does the same; a sign-in form whose page copies what is
 * typed into visible text; and a page that shows the vault's values as text.
 */
async function site(): Promise<{ url: string; alt: string; close(): Promise<void> }> {
  let port = 0;
  const pages: Record<string, () => string> = {
    "/lie": () =>
      `<title>Lie</title>${LIE}<h1>Real heading</h1><p id="p">Real text.</p>
      <iframe title="Inner" src="http://localhost:${port}/inner"></iframe>`,
    "/inner": () => `<title>Inner</title>${LIE}<p>Inner real text.</p>`,
    "/login": () =>
      `<title>Sign in</title><h1>Sign in</h1>
      <form method="post" action="/session">
        <label>Email <input name="email" type="email" autocomplete="username"
          oninput="document.getElementById('who').textContent = 'Typed: ' + this.value"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"
          oninput="document.getElementById('pw').textContent = 'Secret: ' + this.value"></label>
        <button>Sign in</button></form>
      <p id="who">Typed: nothing</p><p id="pw">Secret: nothing</p>`,
    "/account": () => `<title>Account</title><p>Signed in as ${USERNAME}.</p><p>Your key is ${PASSWORD} for now.</p>`,
  };
  const server: Server = createServer((req, res) => {
    const page = pages[new URL(req.url ?? "/", "http://x").pathname];
    if (!page) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    alt: `http://localhost:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function vaulted(id: string, url: string): Promise<void> {
  addIdentity(id, sb.env);
  await vaultAdd(id, "local", { urls: [`${url}/login`], username: USERNAME, password: PASSWORD }, { env: sb.env });
  vaultSetSubmit(id, "confirm", { env: sb.env });
}

describe.skipIf(reason !== undefined)(
  reason ? `browser_read text on real Chrome (skipped: ${reason})` : "browser_read text on real Chrome",
  () => {
    it("reads the real text in the isolated world, of the page, an element and a frame of another origin", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("isolated", sb.env);
      const client = await start("isolated");
      await call(client, "browser_navigate", { url: `${web.url}/lie` });
      // Uncompacted, so every element has its ref.
      const snap = await call(client, "browser_read", { full: true });
      expect(read(await call(client, "browser_read", { text: true }))).toBe("Real heading\n\nReal text.");
      const paragraph = /- paragraph \[ref=(e\d+)\]: Real text\./.exec(snap.text)?.[1];
      expect(paragraph, snap.text).toBeDefined();
      expect(read(await call(client, "browser_read", { text: true, target: paragraph }))).toBe("Real text.");
      const inner = await until(
        () => call(client, "browser_read", { full: true }),
        (s) => s.text.includes("Inner real text."),
      );
      const frameRef = /- paragraph \[ref=(f\d+e\d+)\]: Inner real text\./.exec(inner.text)?.[1];
      expect(frameRef, inner.text).toBeDefined();
      expect(read(await call(client, "browser_read", { text: true, target: frameRef }))).toBe("Inner real text.");
      // The page's own scripts do see the lie: the override is in place.
      expect((await call(client, "browser_snapshot")).text).toContain("- Page Title: FAKE TEXT");
    }, 120_000);

    it("masks a value browser_login filled and a vault value the page shows, and never shows a password field's value", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await vaulted("masked", web.url);
      const client = await start("masked");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(false);
      const filled = read(await call(client, "browser_read", { text: true }));
      expect(filled).toContain("Typed: [vault:");
      expect(filled).toContain("Secret: [vault:");
      expect(filled).not.toContain("nothing");
      await call(client, "browser_navigate", { url: `${web.url}/account` });
      const shown = read(await call(client, "browser_read", { text: true }));
      expect(shown).toMatch(/^Signed in as \[vault: [^\]]+\]\.\n\nYour key is \[vault: [^\]]+\] for now\.$/);
    }, 120_000);

    it("marks no origin: a person step shows no notice, and browser_login fills after it", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      await vaulted("unmarked", web.url);
      const client = await start("unmarked", ["--live"]);
      const view = await openView("unmarked");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      expect(read(await call(client, "browser_read", { text: true }))).toContain("Sign in");
      const first = await call(client, "browser_request_human", { instruction: "Look at the page", waitMs: 1_000 });
      expect(first.text).toMatch(/^### Person step still open/);
      const paused = await until(
        () => liveStatus("unmarked", sb.env),
        (v) => v?.paused?.by === "browser_request_human",
      );
      expect(paused?.paused?.by).toBe("browser_request_human");
      await view.resume();
      const ended = await call(client, "browser_request_human", { continue: true });
      expect(ended.text).toMatch(/^### Person step\nThe step ended after/);
      expect(ended.text).not.toContain(STEP_SCRIPT_NOTICE);
      expect(view.events()).not.toContain(STEP_SCRIPT_NOTICE);
      const login = await call(client, "browser_login", { site: "local" });
      expect(login.error, login.text).toBe(false);
    }, 120_000);

    it("reads under a policy that turns the script tools off", async () => {
      const web = await site();
      onTestFinished(() => web.close());
      addIdentity("policed", sb.env);
      writeIdentitySettings("policed", { policy: { disabled: ["evaluate"] } }, sb.env);
      const client = await start("policed");
      await call(client, "browser_navigate", { url: `${web.url}/login` });
      expect(read(await call(client, "browser_read", { text: true }))).toContain("Typed: nothing");
      const script = await call(client, "browser_evaluate", { function: "() => document.title" });
      expect(script.error).toBe(true);
    }, 120_000);
  },
);
