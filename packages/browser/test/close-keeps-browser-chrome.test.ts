import { execFileSync } from "node:child_process";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveAttachEndpoint } from "../src/engine-attach.js";
import { type SharedHost, createHost, shareHost } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { SESSION_META_KEY } from "../src/session.js";
import { upstream } from "../src/upstream.js";
import {
  alive,
  chromeExecutable,
  chromeUnavailable,
  sandboxProcesses,
  spawnChrome,
  stopSandboxProcesses,
  waitFor,
} from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";
import { type Display, startXvfb, xvfbMissing } from "./helpers/xvfb.js";

/**
 * `browser_close` of a session that holds the browser's last tab, against a real Google Chrome with
 * a window (on a virtual display), where closing the last window makes Chrome quit: with
 * `"sharing": "tabs"` a blank tab that is nobody's stays, Chrome stays open and the next
 * navigation runs at once, with or without a pause; headless, where Chrome stays up with no tab,
 * the close leaves none, as before; with `"sharing": "session"` Chrome closes, as before. Through the built server as an agent runs it (no session id, so the direct session), and
 * in process where the test reads the tab list. Chrome runs on a profile in the sandbox HOME.
 */

const reason = chromeUnavailable() ?? xvfbMissing();
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const A = "aaaaaaaa-3333-4333-8333-333333333333";
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "DISPLAY"] as const;

let sb: Sandbox;
let x: Display | undefined;
let web: { url: string; server: Server };
const saved: Record<string, string | undefined> = {};
const hosts: SharedHost[] = [];
const clients: Client[] = [];
const running: StdioClientTransport[] = [];

beforeAll(async () => {
  const server = createServer((req, res) => {
    const name = (req.url ?? "/").split("?")[0]!.slice(1) || "home";
    res.setHeader("content-type", "text/html");
    res.end(`<title>${name}</title><h1>Page ${name}</h1>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  web = { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
});

afterAll(async () => {
  await new Promise((resolve) => web.server.close(resolve));
});

beforeEach(async () => {
  sb = sandbox();
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HOME = sb.home;
  process.env.XDG_CONFIG_HOME = join(sb.home, ".config");
  process.env.XDG_CACHE_HOME = join(sb.home, ".cache");
  process.env.XDG_DATA_HOME = join(sb.home, ".local", "share");
  process.env.XDG_STATE_HOME = join(sb.home, ".local", "state");
  if (!reason) {
    x = await startXvfb();
    process.env.DISPLAY = x.display;
  }
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const t of running.splice(0)) await t.close().catch(() => {});
  for (const h of hosts.splice(0)) await h.dispose().catch(() => {});
  await stopSandboxProcesses(sb.home);
  x?.stop();
  x = undefined;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  sb.cleanup();
});

async function start(
  sharing: "tabs" | "session",
  maxTabs?: number,
  headless = false,
  cdpEndpoint?: string,
): Promise<{ client: Client; host: SharedHost }> {
  const config = await upstream().tools.resolveCLIConfigForMCP(
    cdpEndpoint
      ? { cdpEndpoint, outputDir: join(sb.home, "output") }
      : { browser: "chrome", userDataDir: join(sb.home, "profile"), headless, outputDir: join(sb.home, "output") },
    {},
  );
  config.browser.launchOptions.chromiumSandbox = true;
  const host = shareHost(
    createHost({ config, cliOptions: {}, tuning: { sharing, ...(maxTabs !== undefined ? { maxTabs } : {}) } }),
  );
  hosts.push(host);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await host.connect(serverSide);
  const client = new Client({ name: "close-keeps-browser", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return { client, host };
}

/** The built server for the identity "work", with a window on the test's display. */
async function server(sharing: "tabs" | "session"): Promise<Client> {
  addIdentity("work", sb.env);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "work", "--browser", "chrome", "--sharing", sharing],
    env: { ...sb.env, DISPLAY: x!.display } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "close-keeps-browser", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, direct = false) {
  const meta = direct ? {} : { _meta: { [SESSION_META_KEY]: A } };
  const res = await client.callTool({ name, arguments: args, ...meta }, undefined, {
    timeout: 60_000,
  });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, isError: res.isError === true || /^### Error/m.test(text) };
}

/** Whether a Chrome of this test still runs. */
const chromeUp = () => sandboxProcesses(sb.home).some((p) => alive(p.pid));

/** The browser process of this test's Chrome (not a renderer, GPU or crash handler process). */
function browserPid(): number | undefined {
  const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const line = out.split("\n").find((l) => l.includes(sb.home) && /chrome/i.test(l) && !/--type=|crashpad/.test(l));
  return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
}

describe.skipIf(reason)(`browser_close of the last tab with a window${reason ? ` (skipped: ${reason})` : ""}`, () => {
  for (const pauseMs of [0, 500]) {
    it(`with "sharing": "tabs", the next navigation runs at once, ${pauseMs} ms after the close`, async () => {
      const client = await server("tabs");
      for (let i = 1; i <= 3; i++) {
        const nav = await call(client, "browser_navigate", { url: `${web.url}/p${i}` }, true);
        expect(nav.isError, `navigation ${i}: ${nav.text}`).toBe(false);
        expect(nav.text).toContain(`Page URL: ${web.url}/p${i}`);
        // The kept blank tab is the one the session navigated: one tab, never two.
        const list = await call(client, "browser_tabs", { action: "list" }, true);
        expect(list.text).not.toMatch(/^- 1: /m);
        if (i === 3) break;
        const pid = browserPid();
        expect(pid).toBeDefined();
        const closed = await call(client, "browser_close", {}, true);
        expect(closed.isError, closed.text).toBe(false);
        expect(closed.text).toContain("Closed 1 tab of this session");
        if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
        // The same Chrome: it did not quit, and the next call needs no new one.
        expect(browserPid()).toBe(pid);
      }
      expect(chromeUp()).toBe(true);
    }, 120_000);
  }

  it("keeps a blank tab that is nobody's: no session's in the tab list, outside the tab cap", async () => {
    const { client, host } = await start("tabs", 1);
    const texts: string[] = [];
    for (let i = 1; i <= 2; i++) {
      const nav = await call(client, "browser_navigate", { url: `${web.url}/p${i}` });
      expect(nav.isError, nav.text).toBe(false);
      texts.push(nav.text);
      const rows = await host.tabs();
      expect(rows).toMatchObject([{ url: `${web.url}/p${i}`, session: A, held: true }]);
      const closed = await call(client, "browser_close");
      texts.push(closed.text);
      expect(closed.isError, closed.text).toBe(false);
      expect(await host.tabs()).toMatchObject([{ url: "about:blank", session: null, held: false, idleMs: null }]);
      const list = await call(client, "browser_tabs", { action: "list" });
      texts.push(list.text);
      expect(list.isError, list.text).toBe(false);
      expect(list.text).toMatch(/^- 0: .*about:blank/m);
      expect(list.text).not.toMatch(/^- 1: /m);
      expect(list.text).not.toContain("in use by");
    }
    // The cap of one tab closed nothing: the kept tab was nobody's, then the session's only tab.
    for (const text of texts) expect(text).not.toContain("closed the least recently used tab");
  }, 120_000);

  it("headless, leaves no tab, as before: the tab list is empty and the next navigation runs", async () => {
    const { client, host } = await start("tabs", undefined, true);
    for (let i = 1; i <= 2; i++) {
      const nav = await call(client, "browser_navigate", { url: `${web.url}/p${i}` });
      expect(nav.isError, nav.text).toBe(false);
      expect(nav.text).toContain(`Page URL: ${web.url}/p${i}`);
      expect(await host.tabs()).toMatchObject([{ url: `${web.url}/p${i}`, session: A }]);
      const closed = await call(client, "browser_close");
      expect(closed.isError, closed.text).toBe(false);
      expect(closed.text).toContain("Closed 1 tab of this session");
      expect(await host.tabs()).toEqual([]);
    }
  }, 120_000);

  it("a headless Chrome started elsewhere, through --cdp-endpoint: no tab is kept, as before", async () => {
    // No --headless here: only the Chrome itself says it has no window.
    const dir = join(sb.home, "remote");
    spawnChrome(chromeExecutable()!, dir, ["--headless=new", "--remote-debugging-port=0", "about:blank"], sb.env);
    const endpoint = await resolveAttachEndpoint({ kind: "dir", dir }, sb.env, process.platform, 20_000);
    const { client, host } = await start("tabs", undefined, false, endpoint);
    for (let i = 1; i <= 2; i++) {
      const nav = await call(client, "browser_navigate", { url: `${web.url}/p${i}` });
      expect(nav.isError, nav.text).toBe(false);
      expect(nav.text).toContain(`Page URL: ${web.url}/p${i}`);
      const closed = await call(client, "browser_close");
      expect(closed.isError, closed.text).toBe(false);
      expect(closed.text).toContain("Closed 1 tab of this session");
      expect(await host.tabs()).toEqual([]);
    }
  }, 120_000);

  it(`with "sharing": "session", browser_close still closes Chrome, and the next call opens it again`, async () => {
    const client = await server("session");
    expect((await call(client, "browser_navigate", { url: `${web.url}/one` }, true)).isError).toBe(false);
    expect(chromeUp()).toBe(true);
    const closed = await call(client, "browser_close", {}, true);
    expect(closed.isError, closed.text).toBe(false);
    expect(closed.text).not.toContain("of this session");
    expect(await waitFor(() => !chromeUp(), 15_000)).toBe(true);
    const again = await call(client, "browser_navigate", { url: `${web.url}/two` }, true);
    expect(again.isError, again.text).toBe(false);
    expect(again.text).toContain(`Page URL: ${web.url}/two`);
  }, 120_000);
});
