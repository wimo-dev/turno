import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BackgroundSession,
  backgroundTabs,
  closeBackgroundTabs,
  openBackgroundSession,
  startBackground,
  stopBackground,
} from "../src/client.js";
import { startedChromePid } from "../src/lifecycle.js";
import { serverViews } from "../src/runtime-stats.js";
import { writeIdentitySettings } from "../src/settings.js";
import { htmlPages } from "./helpers/html-pages.js";
import { alive, chromeUnavailable, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// Pages with given markup, each on an origin of its own.
const pages = await htmlPages();
afterAll(() => pages.close());

/**
 * The background server with a real Google Chrome (headless): a session keeps its tab across
 * connections, "sharing": "tabs" gives each session its own tab, and the rule with a stdio
 * server of the same identity holds both ways with one Chrome. Every Chrome runs on a profile
 * in the test's sandbox HOME. Skipped, with the reason in the suite name, when Chrome is not
 * installed or cannot start (or with TURNO_SKIP_CHROME=1).
 */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const ID = "work";

let sb: Sandbox;
let env: NodeJS.ProcessEnv;
let stateRoot: string;
const stdio: StdioClientTransport[] = [];

beforeEach(() => {
  sb = sandbox();
  // A short state folder, so the Unix socket path fits.
  stateRoot = realpathSync(mkdtempSync(process.platform === "win32" ? join(tmpdir(), "tb-") : "/tmp/tb-"));
  env = { ...sb.env, TURNO_STATE_DIR: stateRoot };
});

afterEach(async () => {
  for (const t of stdio.splice(0)) await t.close().catch(() => {});
  await stopBackground(ID, { env }).catch(() => {});
  await stopSandboxProcesses(sb.home);
  rmSync(stateRoot, { recursive: true, force: true });
  sb.cleanup();
});

function profileDir(): string {
  return join(sb.home, ".local", "share", "turno", "browser", "identities", ID);
}

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

const page = (title: string) => pages.url(`<title>${title}</title><p>${title}</p>`);

async function go(s: BackgroundSession, title: string): Promise<void> {
  const res = await s.callTool("browser_navigate", { url: page(title) });
  expect(res.isError ?? false, textOf(res)).toBe(false);
}

async function titleOf(s: BackgroundSession): Promise<string | undefined> {
  const res = await s.callTool("browser_snapshot", {});
  return /- Page Title: (.*)/.exec(textOf(res))?.[1]?.trim();
}

async function stdioServer(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", ID, "--headless"],
    env: env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  stdio.push(transport);
  const client = new Client({ name: "stdio-agent", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

describe.skipIf(reason !== undefined)(
  reason ? `background server with a real Chrome (skipped: ${reason})` : "background server with a real Chrome",
  () => {
    it("keeps a session's tab across connections, refuses a stdio server, and closes Chrome when stopped", async () => {
      const first = await openBackgroundSession(ID, { env, start: { bin, args: ["--headless"] } });
      await go(first, "first");
      await first.close();
      const chrome = startedChromePid(profileDir());
      expect(chrome !== undefined && alive(chrome)).toBe(true);

      const again = await openBackgroundSession(ID, {
        env,
        start: false,
        session: { id: first.id, protocolVersion: first.protocolVersion! },
      });
      expect(again.resumed).toBe(true);
      expect(await titleOf(again)).toBe("first");

      const agent = await stdioServer();
      const refused = await agent.callTool({ name: "browser_navigate", arguments: { url: page("second") } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain(`is served by its background server (pid ${again.state.pid})`);
      expect(startedChromePid(profileDir())).toBe(chrome);
      expect(await titleOf(again)).toBe("first");

      expect(await stopBackground(ID, { env })).toBe(true);
      expect(await waitFor(() => !alive(chrome!), 10_000), "Chrome closed with the server").toBe(true);
    }, 90_000);

    it("reports its browser, pages, last navigation and memory for status", async () => {
      const session = await openBackgroundSession(ID, { env, start: { bin, args: ["--headless"] } });
      await go(session, "first");
      const [view] = serverViews(ID, env);
      expect(view).toMatchObject({ pid: session.state.pid });
      const chrome = startedChromePid(profileDir());
      expect(view!.browsers).toEqual([
        expect.objectContaining({ engine: "chrome", pid: chrome, pages: { open: 1, parked: 0 } }),
      ]);
      expect(view!.browsers[0]!.launchMs).toBeGreaterThan(0);
      expect(Date.parse(view!.browsers[0]!.lastNavigationAt!)).toBeGreaterThanOrEqual(
        Date.parse(view!.browsers[0]!.launchedAt),
      );
      if (process.platform !== "win32") {
        expect(view!.memory!.processes).toBeGreaterThan(2);
        expect(view!.memory!.browserBytes).toBeGreaterThan(view!.memory!.serverBytes / 10);
      }
      await session.close();
      expect(await stopBackground(ID, { env })).toBe(true);
      expect(serverViews(ID, env)).toEqual([]);
    }, 90_000);

    it('gives each session its own tab with "sharing": "tabs"', async () => {
      writeIdentitySettings(ID, { sharing: "tabs" }, env);
      const a = await openBackgroundSession(ID, { env, start: { bin, args: ["--headless"] } });
      const b = await openBackgroundSession(ID, { env, start: false });
      await go(a, "alpha");
      await go(b, "beta");
      expect(await titleOf(a)).toBe("alpha");
      expect(await titleOf(b)).toBe("beta");
      await a.end();
      await b.end();
    }, 90_000);

    it("lists its tabs and sessions without opening a session or starting Chrome", async () => {
      writeIdentitySettings(ID, { sharing: "tabs" }, env);
      const a = await openBackgroundSession(ID, { env, owner: process.pid, start: { bin, args: ["--headless"] } });
      const before = await backgroundTabs(ID, { env });
      expect(before).toMatchObject({ sharing: "tabs", tabs: [], sessions: [{ owner: process.pid, calls: 0 }] });
      expect(startedChromePid(profileDir()), "a read starts no Chrome").toBeUndefined();
      const b = await openBackgroundSession(ID, { env, start: false });
      await go(a, "alpha");
      await go(b, "beta");
      const read = await backgroundTabs(ID, { env });
      expect(read!.sessions).toHaveLength(2);
      const [sa, sb] = [read!.sessions.find((s) => s.owner === process.pid)!, read!.sessions.find((s) => !s.owner)!];
      expect(read!.tabs).toEqual([
        expect.objectContaining({ url: page("alpha"), title: "alpha", session: sa.id, held: true, parked: false }),
        expect.objectContaining({ url: page("beta"), title: "beta", session: sb.id, held: true }),
      ]);
      expect(read!.tabs[0]!.idleMs).toBeGreaterThanOrEqual(0);
      expect((await backgroundTabs(ID, { env }))!.sessions, "a read opens no session").toHaveLength(2);
      // Tab rows use the same URL mask as every other output, in the URL and in the title.
      const value = randomBytes(12).toString("hex");
      const res = await a.callTool("browser_navigate", { url: `${page(value)}&token=${value}` });
      expect(res.isError ?? false, textOf(res)).toBe(false);
      const masked = (await backgroundTabs(ID, { env }))!.tabs[0]!;
      expect(JSON.stringify(masked)).not.toContain(value);
      expect(masked.url).toMatch(/&token=\[masked:[\w-]+\]$/);
      await a.end();
      await b.end();
      expect(await backgroundTabs(ID, { env })).toMatchObject({
        sessions: [],
        tabs: [{ session: sa.id, held: false }, {}],
      });
    }, 90_000);

    it("closes only the blank tabs, or only the tabs of ended sessions, never a live session's", async () => {
      writeIdentitySettings(ID, { sharing: "tabs" }, env);
      const a = await openBackgroundSession(ID, { env, start: { bin, args: ["--headless"] } });
      const b = await openBackgroundSession(ID, { env, start: false });
      const c = await openBackgroundSession(ID, { env, start: false });
      const d = await openBackgroundSession(ID, { env, start: false });
      await go(a, "alpha");
      // A tab that left about:blank and came back: no session end closes it on its own.
      await go(b, "beta");
      expect((await b.callTool("browser_navigate", { url: "about:blank" })).isError ?? false).toBe(false);
      // Once c ends, its page opens a popup no session holds when a's call asks it to.
      const gamma = pages.url(
        "<title>gamma</title><script>new BroadcastChannel('t').onmessage = () => open('about:blank')</script>",
      );
      expect((await c.callTool("browser_navigate", { url: gamma })).isError ?? false).toBe(false);
      // A live session sitting on about:blank keeps its tab: it holds it.
      await go(d, "delta");
      expect((await d.callTool("browser_navigate", { url: "about:blank" })).isError ?? false).toBe(false);
      await b.end();
      await c.end();
      const urls = async () => (await backgroundTabs(ID, { env }))!.tabs.map((t) => t.url);
      // Its address as every output shows it: through the URL mask.
      const masked = (await urls())[2];
      expect(await urls()).toEqual([page("alpha"), "about:blank", masked, "about:blank"]);
      expect(masked).toMatch(/\/page\?html=/);
      const blank = await closeBackgroundTabs(ID, { blank: true, ended: false }, { env });
      expect(blank).toMatchObject({ closed: [{ url: "about:blank", index: 1 }], failed: [] });
      expect(await urls()).toEqual([page("alpha"), masked, "about:blank"]);
      // While a call runs, a blank tab no session used yet stays: one a popup is opening.
      const call = a.callTool("browser_evaluate", {
        function: "() => { new BroadcastChannel('t').postMessage(1); return new Promise((r) => setTimeout(r, 5000)); }",
      });
      // The popup and the running call, polled every 50 ms for up to 4 s (the call lasts 5 s).
      for (const deadline = Date.now() + 4000; ; await new Promise((r) => setTimeout(r, 50))) {
        const view = (await backgroundTabs(ID, { env }))!;
        if (view.sessions.some((s) => s.calls > 0) && view.tabs.length === 4) break;
        expect(Date.now(), "no popup while the call ran").toBeLessThan(deadline);
      }
      expect(await closeBackgroundTabs(ID, { blank: true, ended: false }, { env })).toMatchObject({ closed: [] });
      await call;
      const popup = await closeBackgroundTabs(ID, { blank: true, ended: false }, { env });
      expect(popup).toMatchObject({ closed: [{ url: "about:blank", session: null }] });
      const ended = await closeBackgroundTabs(ID, { blank: false, ended: true }, { env });
      expect(ended).toMatchObject({ closed: [{ url: masked }], failed: [] });
      expect(await urls()).toEqual([page("alpha"), "about:blank"]);
      expect(await titleOf(a)).toBe("alpha");
      await go(d, "delta");
      await a.end();
      await d.end();
    }, 90_000);

    it('closes nothing while a session holds the browser ("sharing": "session")', async () => {
      writeIdentitySettings(ID, { sharing: "session" }, env);
      const a = await openBackgroundSession(ID, { env, start: { bin, args: ["--headless"] } });
      await go(a, "alpha");
      for (const args of [{ action: "new" }, { action: "select", index: 0 }])
        expect((await a.callTool("browser_tabs", args)).isError ?? false).toBe(false);
      const urls = async () => (await backgroundTabs(ID, { env }))!.tabs.map((t) => t.url);
      expect(await closeBackgroundTabs(ID, { blank: true, ended: true }, { env })).toEqual({
        closed: [],
        failed: [],
        refused: expect.stringMatching(
          /^session \w{8} holds the browser \("sharing": "session"\), and its tabs are its own$/,
        ),
      });
      expect(await urls()).toEqual([page("alpha"), "about:blank"]);
      // Its tabs are the lease holder's, not "no session".
      const view = (await backgroundTabs(ID, { env }))!;
      const lease = view.sessions.find((s) => s.lease)?.id;
      expect(view.tabs.map((t) => t.session)).toEqual([lease, lease]);
      await a.end();
      expect(await closeBackgroundTabs(ID, { blank: true, ended: false }, { env })).toMatchObject({
        closed: [{ url: "about:blank" }],
      });
      expect(await urls()).toEqual([page("alpha")]);
    }, 90_000);

    it("does not start while a stdio server has the identity's Chrome open", async () => {
      const agent = await stdioServer();
      const res = await agent.callTool({ name: "browser_navigate", arguments: { url: page("agent") } });
      expect(res.isError ?? false, textOf(res)).toBe(false);
      const chrome = startedChromePid(profileDir());
      await expect(startBackground(ID, { env, bin, args: ["--headless"] })).rejects.toThrow(
        /is in use by turno-browser-mcp .* so it starts only when no other process has it open/s,
      );
      expect(startedChromePid(profileDir())).toBe(chrome);
      expect(alive(chrome!)).toBe(true);
    }, 90_000);

    it("serves turno-browser do from the shell: one session keeps its tab across commands", () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const tb = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], {
          env: { ...env, TURNO_NO_INPUT: "1" },
          encoding: "utf8",
          timeout: 60_000,
        });
      expect(tb("add", ID).status).toBe(0);
      // Started ahead, headless; `do` would start it on its own too.
      expect(tb("background", "start", ID, "--headless").stdout).toMatch(/^started the background server of "work"/);
      const open = tb("do", ID, "open", page("shell"));
      expect(open.stderr).toBe("");
      expect(open.stdout).toContain("title: shell");
      expect(tb("do", ID, "read").stdout.trim()).toBe("shell");
      const json = JSON.parse(tb("do", ID, "snapshot", "--json").stdout);
      expect(json).toMatchObject({ identity: ID, server: "background", session: { resumed: true }, ok: true });
      expect(tb("tabs", ID).stdout).toMatch(
        /^0 {2}\S+ {2}"shell" {2}session \w{8} \(\S+, pid \d+, holds it\) {2}idle \d+s\n$/,
      );
      expect(tb("sessions", ID).stdout).toMatch(/^\w{8} {2}\S+ \(pid \d+\) {2}idle \d+s {2}1 tab\n$/);
      // Tab rows use the same URL mask as every other output.
      const value = randomBytes(12).toString("hex");
      expect(tb("do", ID, "open", `${page(value)}&token=${value}`).status).toBe(0);
      const masked = tb("tabs", ID).stdout;
      expect(masked).not.toContain(value);
      expect(masked).toMatch(/&token=\[masked:[\w-]+\]/);
      expect(tb("do", ID, "end").stdout).toBe(
        `ended session default of ${ID}\nChrome stays open in the background server until it has been idle for 15m; turno-browser background stop ${ID} closes it now.\n`,
      );
      expect(tb("tabs", ID).stdout).toMatch(/session \w{8} \(ended\)/);
      expect(tb("background", "status", "--json").stdout).toContain(`"identity": "${ID}"`);
      expect(tb("background", "stop", ID).stdout).toMatch(/^stopped the background server of "work"/);
    }, 90_000);
  },
);
