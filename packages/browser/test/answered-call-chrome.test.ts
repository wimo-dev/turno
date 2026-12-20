import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabGovernor } from "../src/governor.js";
import { createHost, serve } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { Recording } from "../src/recordings.js";
import { SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * A call the watchdog answered, or the client cancelled, starts no action after that: an action held
 * before it began (a pace slot, a slow page) does not run once its call is over, a batch starts no
 * further step, a read included, and a shared session's tabs do not close. Its answer says the
 * action was not run, and the agent may call it again; one whose action began says it stays done.
 * Against a real Google Chrome, through the built server (headless, with the live view, as CI runs
 * it), or in process where the test holds a step of the call.
 */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

let sb: Sandbox;
let server: Server | undefined;
const running: StdioClientTransport[] = [];
const clients: Client[] = [];
/** Each request the site answered: its path, and when, in this process's clock. */
let served: { path: string; at: number }[] = [];
beforeEach(() => {
  sb = sandbox();
  served = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/**
 * A site: `/slow` answers after 4 s; any other path is a plain page.
 */
async function site(): Promise<string> {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = u.pathname;
    if (path === "/favicon.ico") return void res.end();
    served.push({ path, at: Date.now() });
    res.setHeader("content-type", "text/html");
    if (path === "/slow") return void setTimeout(() => res.end("<title>slow</title>"), 4_000);
    res.end(`<title>${path.slice(1) || "home"}</title><p>${path}</p>`);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

async function start(env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", "site", "--headless"],
    env: { ...sb.env, ...env } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "answered-call", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const t0 = Date.now();
  try {
    const res = await client.callTool({ name, arguments: args }, undefined, {
      timeout: 60_000,
      ...(signal ? { signal } : {}),
    });
    const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
    return { text, isError: res.isError === true, ms: Date.now() - t0, at: Date.now() };
  } catch (error) {
    return { text: String(error), isError: true, ms: Date.now() - t0, at: Date.now() };
  }
}

/**
 * `call`, called again while its answer says it was not run (answered under a short limit before
 * its action began, on a slow machine), 3 times at most.
 */
async function run(client: Client, name: string, args: Record<string, unknown> = {}) {
  let last = await call(client, name, args);
  for (let i = 1; i < 3 && last.text.includes(`${name} was not run`); i++) last = await call(client, name, args);
  return last;
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A host in process for the identity "site", headless, recording as by default, with its tabs
 * shared between sessions when `sharing`. The pages it screenshots are in `pages`.
 */
async function inProcess(o: { sharing?: boolean } = {}): Promise<{ client: Client; pages: Page[] }> {
  addIdentity("site", sb.env);
  writeIdentitySettings("site", o.sharing ? { sharing: "tabs" } : {}, sb.env);
  vi.stubEnv("HOME", sb.home);
  vi.stubEnv("XDG_CONFIG_HOME", join(sb.home, ".config"));
  vi.stubEnv("XDG_CACHE_HOME", join(sb.home, ".cache"));
  vi.stubEnv("XDG_DATA_HOME", join(sb.home, ".local", "share"));
  vi.stubEnv("XDG_STATE_HOME", join(sb.home, ".local", "state"));
  const config = await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: join(sb.home, "profile"), headless: true, outputDir: join(sb.home, "output") },
    {},
  );
  const proto = Recording.prototype as unknown as { shoot: (page: Page) => Promise<Buffer | undefined> };
  const shoot = proto.shoot;
  const pages: Page[] = [];
  vi.spyOn(proto, "shoot").mockImplementation(async function (this: unknown, page: Page) {
    if (!pages.includes(page)) pages.push(page);
    return await shoot.call(this, page);
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await serve(createHost({ config, cliOptions: {}, identity: { id: "site", env: sb.env } }), serverSide);
  const client = new Client({ name: "answered-call", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return { client, pages };
}

/** Each `page.ariaSnapshot` (a snapshot, as upstream takes it) from now on: when it was taken. */
function snapshotsOf(page: Page): number[] {
  const at: number[] = [];
  const own = page.ariaSnapshot.bind(page);
  vi.spyOn(page, "ariaSnapshot").mockImplementation(async (...args: Parameters<Page["ariaSnapshot"]>) => {
    at.push(Date.now());
    return await own(...args);
  });
  return at;
}
const hits = (path: string) => served.filter((s) => s.path === path);

describe.skipIf(reason !== undefined)(
  reason ? `a call answered or cancelled (skipped: ${reason})` : "a call answered or cancelled",
  () => {
    it("does not navigate once the watchdog answered a navigation the pace held, and says it may be called again", async () => {
      const url = await site();
      writeIdentitySettings(
        "site",
        { pace: { budgets: [{ match: "127.0.0.1:*/b", limit: 1, window: "12s" }] } },
        sb.env,
      );
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "2s" });
      // Chrome starts within the first call, and on a busy machine that alone takes about the 2 s:
      // the browser is up before the calls the test times.
      await expect
        .poll(async () => (await call(client, "browser_navigate", { url: `${url}/a` })).isError, { timeout: 30_000 })
        .toBe(false);
      expect((await call(client, "browser_navigate", { url: `${url}/b` })).isError).toBe(false);
      await run(client, "browser_navigate", { url: `${url}/a` });
      // The pace holds the second /b until its slot, past the call's limit: the watchdog answers it.
      const held = await call(client, "browser_navigate", { url: `${url}/b` });
      expect(held.isError, held.text).toBe(true);
      expect(held.text).toContain("browser_navigate did not finish within 2 s");
      expect(held.text).toContain(
        "browser_navigate was not run: its action had not started, and it will not start now. You may call it again.",
      );
      // Its slot comes, and the navigation the call no longer waits for does not go.
      await settle(13_000 - (held.at - hits("/b")[0]!.at));
      expect(hits("/b")).toHaveLength(1);
      expect((await call(client, "browser_tabs", { action: "list" })).text).toContain(`${url}/a`);
    }, 120_000);

    it("does not navigate once the client cancelled a navigation the pace held", async () => {
      const url = await site();
      writeIdentitySettings(
        "site",
        { pace: { budgets: [{ match: "127.0.0.1:*/b", limit: 1, window: "8s" }] } },
        sb.env,
      );
      const client = await start();
      expect((await call(client, "browser_navigate", { url: `${url}/b` })).isError).toBe(false);
      await call(client, "browser_navigate", { url: `${url}/a` });
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 1_000);
      const cancelled = await call(client, "browser_navigate", { url: `${url}/b` }, cancel.signal);
      expect(cancelled.isError, cancelled.text).toBe(true);
      await settle(9_000 - (cancelled.at - hits("/b")[0]!.at));
      expect(hits("/b")).toHaveLength(1);
      expect((await call(client, "browser_tabs", { action: "list" })).text).toContain(`${url}/a`);
    }, 120_000);

    it("starts no further step of a batch the client cancelled", async () => {
      const url = await site();
      const client = await start();
      await call(client, "browser_navigate", { url: `${url}/a` });
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 1_000);
      const batch = await call(
        client,
        "browser_batch",
        {
          actions: [
            { tool: "browser_navigate", arguments: { url: `${url}/slow` } },
            { tool: "browser_navigate", arguments: { url: `${url}/after` } },
          ],
        },
        cancel.signal,
      );
      expect(batch.isError, batch.text).toBe(true);
      // Its first step ends at 4 s; the second never starts.
      await settle(5_000);
      expect(hits("/slow")).toHaveLength(1);
      expect(hits("/after")).toHaveLength(0);
    }, 120_000);

    it("says the action stays done when the call limit answers a call whose action began", async () => {
      const url = await site();
      const client = await start({ TURNO_BROWSER_CALL_TIMEOUT: "2s" });
      await run(client, "browser_navigate", { url: `${url}/a` });
      const slow = await run(client, "browser_navigate", { url: `${url}/slow` });
      expect(slow.isError, slow.text).toBe(true);
      expect(slow.text).toContain("browser_navigate did not finish within 2 s");
      expect(slow.text).toContain("What it did in the browser stays done");
      expect(slow.text).not.toContain("was not run");
      expect(hits("/slow")).toHaveLength(1);
    }, 120_000);

    it("starts no step a batch asked for once the client cancelled it, a snapshot included", async () => {
      const url = await site();
      const { client, pages } = await inProcess();
      await call(client, "browser_navigate", { url: `${url}/a` });
      const snaps = snapshotsOf(pages[0]!);
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 1_000);
      const batch = await call(
        client,
        "browser_batch",
        {
          actions: [
            { tool: "browser_wait_for", arguments: { time: 3 } },
            { tool: "browser_snapshot" },
            { tool: "browser_navigate", arguments: { url: `${url}/after` } },
          ],
        },
        cancel.signal,
      );
      expect(batch.isError, batch.text).toBe(true);
      const cancelled = Date.now();
      // The first step ends at 3 s, with the snapshot upstream takes for its own result; neither
      // the snapshot step nor the navigation after it runs.
      await settle(4_000);
      expect(snaps.filter((at) => at >= cancelled)).toHaveLength(1);
      expect(hits("/after")).toHaveLength(0);
    }, 120_000);

    it("opens no tab for a session whose first call the client cancelled just before the tab, a stock call or a batch", async () => {
      const url = await site();
      const { client } = await inProcess({ sharing: true });
      const as = (session: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
        client.callTool({ name, arguments: args, _meta: { [SESSION_META_KEY]: session } }, undefined, {
          timeout: 60_000,
          ...(signal ? { signal } : {}),
        });
      // The first session takes the browser's free tab: each one after it opens its own.
      await as("aaaaaaaa-0000-4000-8000-00000000000a", "browser_navigate", { url: `${url}/a` });
      const own = Recording.prototype.settled;
      const asked = [
        ["bbbbbbbb-0000-4000-8000-00000000000b", "browser_navigate", { url: `${url}/b` }],
        [
          "cccccccc-0000-4000-8000-00000000000c",
          "browser_batch",
          { actions: [{ tool: "browser_navigate", arguments: { url: `${url}/c` } }] },
        ],
      ] as const;
      for (const [session, name, args] of asked) {
        // The cancel lands in the wait right before the new tab: the recording's screenshots.
        const cancel = new AbortController();
        const settled = vi.spyOn(Recording.prototype, "settled").mockImplementation(async function (this: Recording) {
          cancel.abort();
          await settle(50);
          return await own.call(this);
        });
        await expect(as(session, name, args, cancel.signal)).rejects.toThrow(/AbortError/);
        await settle(500);
        settled.mockRestore();
      }
      const tabs = await as("aaaaaaaa-0000-4000-8000-00000000000a", "browser_tabs", { action: "list" });
      const text = (tabs as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join("\n");
      expect(text.match(/^- \d+:/gm), text).toHaveLength(1);
      expect([...hits("/b"), ...hits("/c")]).toEqual([]);
    }, 120_000);

    it("does not close a shared session's tabs once the client cancelled browser_close", async () => {
      const url = await site();
      const { client } = await inProcess({ sharing: true });
      await call(client, "browser_navigate", { url: `${url}/a` });
      // The close waits 1.5 s before its first step; the client cancels it at 0.5 s.
      const quiet = TabGovernor.prototype.quiet;
      vi.spyOn(TabGovernor.prototype, "quiet").mockImplementation(async function (this: TabGovernor) {
        await settle(1_500);
        return await quiet.call(this);
      });
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 500);
      const closed = await call(client, "browser_close", {}, cancel.signal);
      expect(closed.isError, closed.text).toBe(true);
      await settle(2_000);
      vi.mocked(TabGovernor.prototype.quiet).mockRestore();
      const tabs = await call(client, "browser_tabs", { action: "list" });
      expect(tabs.text).toContain(`${url}/a`);
    }, 120_000);
  },
);
