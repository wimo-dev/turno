import { existsSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { camoufoxProfileDir, findPlaywrightCore } from "../src/engine-camoufox.js";
import { addIdentity } from "../src/identities.js";
import { liveLink, livePause, liveResume, liveStatus } from "../src/live-client.js";
import { listRecordings } from "../src/recordings.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd } from "../src/vault.js";
import { stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { type FakeSecretStore, fakeSecretStore } from "./helpers/fake-secret-store.js";
import { localProxy } from "./helpers/local-proxy.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The camoufox engine against a real Firefox build, through the built server: every stock tool
 * once, on a page the test serves on 127.0.0.1. It runs only when TURNO_CAMOUFOX_PATH names a
 * Camoufox (or another Playwright-compatible Firefox build) and TURNO_PLAYWRIGHT_CORE a stock
 * playwright-core of patchright-core's minor version; turno never downloads either, and neither
 * does this test. The browser runs headless on a throwaway profile in the sandbox HOME.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const exe = process.env.TURNO_CAMOUFOX_PATH;
const core = process.env.TURNO_PLAYWRIGHT_CORE;
const reason = !exe
  ? "TURNO_CAMOUFOX_PATH is not set"
  : !isAbsolute(exe) || !existsSync(exe)
    ? `TURNO_CAMOUFOX_PATH (${exe}) is not a file`
    : !core || !findPlaywrightCore({ TURNO_PLAYWRIGHT_CORE: core })?.ok
      ? "TURNO_PLAYWRIGHT_CORE does not name a playwright-core of patchright-core's minor version"
      : undefined;

const PAGE = `<title>fox</title>
<h1>Camoufox page</h1>
<a href="/second">Second page</a>
<form><label>Name <input name="name"></label>
<label>Agree <input type="checkbox" name="agree"></label>
<label>Color <select name="color"><option value="red">Red</option><option value="blue">Blue</option></select></label>
<label>File <input type="file" name="file"></label></form>
<button onclick="document.getElementById('out').textContent='clicked'">Press</button>
<button onclick="setTimeout(() => alert('hello'), 0)">Alert</button>
<div id="src" draggable="true">Drag me</div>
<div id="dst" ondragover="event.preventDefault()" ondrop="event.preventDefault();document.getElementById('out').textContent='dropped'">Drop here</div>
<p id="out">idle</p>
<script>console.log('fox-console')</script>`;

const LOGIN = `<title>Sign in</title><form onsubmit="event.preventDefault()">
<label>Email <input name="email" type="email" autocomplete="username"></label>
<label>Password <input name="password" type="password" autocomplete="current-password"></label>
<button>Sign in</button></form>`;

/**
 * A page whose own scripts change what `innerText` and `textContent` return, with an SVG part
 * (not an HTML element: it has no innerText) and a second body added to the root element.
 */
const SPOOF = `<title>spoof</title><h1>Real heading</h1><p>Real text</p>
<svg width="200" height="40"><text id="label" x="0" y="20">Chart label</text></svg>
<script>
document.documentElement.appendChild(document.createElement("body")).append("Second body text");
for (const [proto, key] of [[HTMLElement.prototype, "innerText"], [Node.prototype, "textContent"]])
  Object.defineProperty(proto, key, { get: () => "spoofed", configurable: true });
</script>`;

/** The function `do read` ran with browser_evaluate before browser_read read the text itself. */
const READ_FUNCTION =
  "(element) => { const node = element || document.body || document.documentElement; if (!node) return ''; const text = typeof node.innerText === 'string' ? node.innerText : node.textContent; return String(text || '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim(); }";

let web: Server;
let base = "";
beforeAll(async () => {
  web = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      req.url === "/second"
        ? "<title>second</title><p>Second page</p>"
        : req.url === "/login"
          ? LOGIN
          : req.url === "/spoof"
            ? SPOOF
            : PAGE,
    );
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(web.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((r) => web.close(() => r(undefined)));
});

let sb: Sandbox;
let store: FakeSecretStore;
const proxies: Server[] = [];
/** The server's stderr, shown when a call fails. */
let serverLog = "";
const running: StdioClientTransport[] = [];
beforeEach(() => {
  serverLog = "";
  sb = sandbox();
  store = fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  for (const p of proxies.splice(0)) {
    p.closeAllConnections();
    await new Promise((r) => p.close(() => r(undefined)));
  }
  sb.cleanup();
});

/** Starts the server; `sampling` answers MCP sampling requests (the act model) with the prompt's text. */
async function start(args: string[], sampling?: (prompt: string) => string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--headless", ...args],
    env: { ...sb.env, TURNO_CAMOUFOX_PATH: exe!, TURNO_PLAYWRIGHT_CORE: core! } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (d: Buffer) => {
    serverLog += d.toString();
  });
  running.push(transport);
  const client = new Client({ name: "camoufox", version: "0.0.0" }, { capabilities: sampling ? { sampling: {} } : {} });
  if (sampling)
    client.setRequestHandler(CreateMessageRequestSchema, async (request) => {
      const prompt = [
        request.params.systemPrompt ?? "",
        ...request.params.messages.map((m) => (m.content as { text?: string }).text ?? ""),
      ].join("\n");
      return { role: "assistant", model: "test-client-model", content: { type: "text", text: sampling(prompt) } };
    });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args }).catch((error: Error) => {
    throw new Error(`${name}: ${error.message}\nserver stderr:\n${serverLog}`);
  });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

function ref(snapshot: string, role: string, name: string): string {
  const line = snapshot.split("\n").find((l) => l.includes(`${role} "${name}"`) && /\[ref=/.test(l));
  const m = line && /\[ref=([^\]]+)\]/.exec(line);
  if (!m) throw new Error(`no ${role} "${name}" in ${snapshot}`);
  return m[1]!;
}

describe.skipIf(reason)("the camoufox engine with a real Firefox build", () => {
  it("runs every stock tool but browser_run_code_unsafe", async () => {
    const client = await start(["--engine", "camoufox"]);
    const ok = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(client, name, args);
      expect(r.error, `${name}: ${r.text}`).toBe(false);
      return r.text;
    };
    await ok("browser_navigate", { url: base });
    const snap = await ok("browser_snapshot");
    expect(snap).toContain("Camoufox page");
    expect(await ok("browser_find", { text: "Drop here" })).toContain("Drop here");
    expect(await ok("browser_evaluate", { function: "() => navigator.userAgent" })).toMatch(/Firefox\//);
    await ok("browser_type", { target: ref(snap, "textbox", "Name"), text: "Ada" });
    await ok("browser_fill_form", {
      fields: [{ name: "Agree", type: "checkbox", target: ref(snap, "checkbox", "Agree"), value: "true" }],
    });
    await ok("browser_select_option", { target: ref(snap, "combobox", "Color"), values: ["blue"] });
    await ok("browser_hover", { target: ref(snap, "button", "Press") });
    await ok("browser_click", { target: ref(snap, "button", "Press") });
    await ok("browser_wait_for", { text: "clicked" });
    await ok("browser_press_key", { key: "Tab" });
    await ok("browser_drag", { startTarget: "#src", endTarget: "#dst" });
    await ok("browser_drop", { target: "#dst", data: { "text/plain": "hello" } });
    const file = join(sb.home, "upload.txt");
    writeFileSync(file, "upload");
    await ok("browser_click", { target: 'input[type="file"]' });
    await ok("browser_file_upload", { paths: [file] });
    await ok("browser_click", { target: ref(snap, "button", "Alert") });
    await ok("browser_handle_dialog", { accept: true });
    expect(await ok("browser_console_messages")).toContain("fox-console");
    expect(await ok("browser_network_requests", { static: true })).toContain(base);
    await ok("browser_network_request", { index: 1 });
    await ok("browser_emulate_media", { colorScheme: "dark" });
    await ok("browser_take_screenshot");
    await ok("browser_resize", { width: 900, height: 700 });
    await ok("browser_navigate", { url: `${base}/second` });
    await ok("browser_navigate_back");
    await ok("browser_tabs", { action: "new", url: `${base}/second` });
    expect(await ok("browser_tabs", { action: "list" })).toContain("second");
    await ok("browser_tabs", { action: "close" });
    await ok("browser_batch", {
      actions: [{ tool: "browser_navigate", arguments: { url: base } }, { tool: "browser_snapshot" }],
    });
    const refused = await call(client, "browser_run_code_unsafe", { code: "async (page) => 1" });
    expect(refused.error).toBe(true);
    expect(refused.text).toMatch(/not available with the Camoufox engine/);
    await ok("browser_close");
  }, 180_000);

  it("keeps an identity's Firefox profile apart from its Chrome profile", async () => {
    addIdentity("fox", sb.env);
    writeIdentitySettings("fox", { engine: "camoufox", languages: ["de-DE", "de"] }, sb.env);
    const client = await start(["--identity", "fox"]);
    expect((await call(client, "browser_navigate", { url: base })).error).toBe(false);
    const langs = await call(client, "browser_evaluate", { function: "() => navigator.languages.join(',')" });
    expect(langs.text).toContain("de-DE,de");
    expect(existsSync(camoufoxProfileDir("fox", sb.env))).toBe(true);
    await call(client, "browser_close");
  }, 90_000);

  it("sends an identity's traffic through its proxy, with the password from the secret store", async () => {
    const password = "F0x proxy&<pass>";
    const proxy = await localProxy("alice", password, async (server) => {
      proxies.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return (server.address() as { port: number }).port;
    });
    store.write("fox-proxy", password);
    addIdentity("fox", sb.env);
    writeIdentitySettings(
      "fox",
      { engine: "camoufox", proxy: { server: proxy.server, username: "alice", password: "keychain:fox-proxy" } },
      sb.env,
    );
    const client = await start(["--identity", "fox"]);
    const nav = await call(client, "browser_navigate", { url: base });
    expect(nav.error, nav.text).toBe(false);
    expect(proxy.seen.relayed).toContain("/");
    const listed = await call(client, "browser_network_requests", { static: true });
    const detail = await call(client, "browser_network_request", { index: 1 });
    for (const r of [nav, listed, detail]) {
      expect(r.text.includes(password)).toBe(false);
      expect(r.text.includes(Buffer.from(`alice:${password}`).toString("base64"))).toBe(false);
    }
    await call(client, "browser_close");
  }, 90_000);

  it("works with humanize and recordings, and with tab sharing", async () => {
    addIdentity("fox", sb.env);
    // One session, so browser_close closes the browser and ends the recording.
    writeIdentitySettings(
      "fox",
      {
        engine: "camoufox",
        humanize: { level: "light", seed: 1 },
        record: { flows: true, traces: true, screenshots: true },
        sharing: "session",
      },
      sb.env,
    );
    const client = await start(["--identity", "fox"]);
    const nav = await call(client, "browser_navigate", { url: base });
    expect(nav.error, nav.text).toBe(false);
    const snap = (await call(client, "browser_snapshot")).text;
    for (const [name, args] of [
      ["browser_type", { target: ref(snap, "textbox", "Name"), text: "Ada" }],
      ["browser_click", { target: ref(snap, "button", "Press") }],
      ["browser_wait_for", { text: "clicked" }],
    ] as const) {
      const r = await call(client, name, args);
      expect(r.error, `${name}: ${r.text}`).toBe(false);
    }
    await call(client, "browser_close");
    const ended = await waitFor(() => listRecordings("fox", sb.env)[0]?.ended !== undefined, 15_000);
    expect(ended, `${JSON.stringify(listRecordings("fox", sb.env))}\n${serverLog}`).toBe(true);
    const [rec] = listRecordings("fox", sb.env);
    expect(rec!.traces.length, JSON.stringify(rec)).toBeGreaterThanOrEqual(1);
    expect(rec!.screenshots).toBeGreaterThan(0);

    addIdentity("shared", sb.env);
    writeIdentitySettings("shared", { engine: "camoufox", sharing: "tabs", record: { traces: true } }, sb.env);
    const tabs = await start(["--identity", "shared"]);
    const opened = await call(tabs, "browser_navigate", { url: base });
    expect(opened.error, opened.text).toBe(false);
    expect((await call(tabs, "browser_snapshot")).text).toContain("Camoufox page");
    // Closing the session's tabs, the browser's last, leaves the browser open as it says: the
    // recording goes on, and the next call needs no new browser (a new one starts a new recording).
    const closed = await call(tabs, "browser_close");
    expect(closed.text).toContain("The browser stays open");
    const again = await call(tabs, "browser_navigate", { url: `${base}/second` });
    expect(again.error, again.text).toBe(false);
    const recordings = listRecordings("shared", sb.env);
    expect(recordings.length, JSON.stringify(recordings)).toBe(1);
    expect(recordings[0]!.ended, JSON.stringify(recordings)).toBeUndefined();
  }, 90_000);
  it("runs natural language actions, browser_login and the live view's pause, and refuses the view and captcha solving", async () => {
    const password = "F0x vault&<pass>";
    addIdentity("fox", sb.env);
    writeIdentitySettings("fox", { engine: "camoufox", act: {}, live: { enabled: true } }, sb.env);
    await vaultAdd("fox", "local", { urls: [`${base}/login`], username: "ada@example.com", password }, { env: sb.env });
    const prompts: string[] = [];
    const client = await start(["--identity", "fox"], (prompt) => {
      prompts.push(prompt);
      const steps = (prompt.match(/^\d+\. /gm) ?? []).length;
      const at = (tool: string, args: Record<string, unknown>) =>
        JSON.stringify({ tool, arguments: args, why: "test" });
      if (steps === 0)
        return at("browser_type", { target: ref(prompt, "textbox", "Name"), element: "Name", text: "Ada" });
      if (steps === 1) return at("browser_click", { target: ref(prompt, "button", "Press"), element: "Press" });
      return JSON.stringify({ done: true, success: true, summary: "pressed" });
    });
    // The view needs a CDP screencast; pause and resume do not.
    const before = await liveStatus("fox", sb.env);
    expect(before?.view.reason).toMatch(/^The view is a Chrome DevTools Protocol screencast/);
    await expect(liveLink("fox", sb.env)).rejects.toThrow(/Camoufox is a Firefox build/);

    expect((await call(client, "browser_navigate", { url: base })).error).toBe(false);
    const acted = await call(client, "browser_act", { instruction: "Type Ada as the name, then press the button" });
    expect(acted.error, `${acted.text}\n${serverLog}`).toBe(false);
    expect(prompts.length).toBeGreaterThanOrEqual(3);
    expect(prompts[0]).toContain("Camoufox page");
    // Read without a script: browser_login refuses an origin where a script of the agent ran.
    const out = await call(client, "browser_read", { text: true });
    expect(out.text).toContain("clicked");

    expect((await call(client, "browser_navigate", { url: `${base}/login` })).error).toBe(false);
    const login = await call(client, "browser_login", { site: "local" });
    expect(login.error, login.text).toBe(false);
    expect(login.text.includes(password)).toBe(false);
    // The vault guard holds the page on Firefox too: no script reads the filled values back.
    const read = await call(client, "browser_evaluate", {
      function: "() => document.querySelector('input[type=password]').value",
    });
    expect(read.error).toBe(true);
    expect(read.text).toMatch(/holds values browser_login filled from the vault/);

    const running = await liveStatus("fox", sb.env);
    expect(running?.engine).toBe("camoufox");
    expect(running?.view.available).toBe(false);
    expect((await livePause("fox", sb.env)).paused).not.toBeNull();
    expect((await liveResume("fox", sb.env)).paused).toBeNull();
    await call(client, "browser_close");

    // captcha with engine camoufox is refused in identity.json; with --engine camoufox, by the tool.
    addIdentity("solver", sb.env);
    writeIdentitySettings(
      "solver",
      { captcha: { provider: "task-api", endpoint: "https://solver.example.com", key: "keychain:solver" } },
      sb.env,
    );
    const solver = await start(["--identity", "solver", "--engine", "camoufox"]);
    const refused = await call(solver, "browser_solve_captcha", {});
    expect(refused.error).toBe(true);
    expect(refused.text).toMatch(/browser_solve_captcha is not available with the Camoufox engine/);
  }, 120_000);

  it("reads the page's text with browser_read out of the page scripts' reach, so browser_login fills after it", async () => {
    addIdentity("reader", sb.env);
    writeIdentitySettings("reader", { engine: "camoufox" }, sb.env);
    await vaultAdd(
      "reader",
      "local",
      { urls: [`${base}/login`], username: "ada@example.com", password: "pw" },
      {
        env: sb.env,
      },
    );
    const client = await start(["--identity", "reader"]);
    const text = async (args: Record<string, unknown> = {}) => {
      const r = await call(client, "browser_read", { text: true, ...args });
      expect(r.error, r.text).toBe(false);
      return JSON.parse(r.text.replace(/^### Result\n/, "")) as string;
    };

    // Reading runs no script of the agent: browser_login still fills the page it read.
    expect((await call(client, "browser_navigate", { url: `${base}/login` })).error).toBe(false);
    expect(await text()).toMatch(/^Email\s+Password\s+Sign in$/);
    const login = await call(client, "browser_login", { site: "local" });
    expect(login.error, login.text).toBe(false);

    // The page's own getters do not reach it, and an SVG part gives its text content.
    expect((await call(client, "browser_navigate", { url: `${base}/spoof` })).error).toBe(false);
    const page = await text();
    expect(page).toContain("Real heading\n\nReal text");
    expect(page).not.toContain("spoofed");
    // The page is its first body, as document.body is.
    expect(page).not.toContain("Second body text");
    // The whole snapshot, with the refs of the parts a compact one leaves out.
    const snap = (await call(client, "browser_read", { full: true })).text;
    expect(await text({ target: ref(snap, "heading", "Real heading") })).toBe("Real heading");
    const svg = /img "Chart label" \[ref=([^\]]+)\]|img \[ref=([^\]]+)\]: Chart label/.exec(snap);
    expect(svg, snap).not.toBeNull();
    expect(await text({ target: svg![1] ?? svg![2] })).toBe("Chart label");

    // The same text the function `do read` ran with browser_evaluate printed.
    expect((await call(client, "browser_navigate", { url: base })).error).toBe(false);
    const read = await text();
    const evaluated = await call(client, "browser_evaluate", { function: READ_FUNCTION });
    expect(evaluated.error, evaluated.text).toBe(false);
    expect(read).toBe(JSON.parse(evaluated.text.split("\n### ")[0]!.replace(/^### Result\n/, "")));
    expect(read).toContain("Camoufox page");
    await call(client, "browser_close");
  }, 120_000);
});
