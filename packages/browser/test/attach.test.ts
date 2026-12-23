import { randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Browser } from "patchright-core";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { resolveAttachEndpoint } from "../src/engine-attach.js";
import { writeFlow } from "../src/flows.js";
import { reputationPath } from "../src/reputation.js";
import { playwright } from "../src/upstream.js";
import {
  alive,
  chromeExecutable,
  chromeUnavailable,
  spawnChrome,
  stopSandboxProcesses,
  waitFor,
} from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// Pages with given markup, each on an origin of its own.
const pages = await htmlPages();
afterAll(() => pages.close());

/**
 * Attach mode against a real Google Chrome that the test starts itself, the way a user's Chrome
 * would be running: its own throwaway `--user-data-dir` in the sandbox HOME and
 * `--remote-debugging-port=0`, so Chrome picks a free port and writes `DevToolsActivePort`
 * there (the file `--attach <dir>` reads, as `auto` reads the default profile's). Nothing here
 * touches a real profile or a running Chrome of the user's.
 *
 * Checks that turno opens a tab of its own, never changes or closes the "user's" tabs (refusing
 * `browser_tabs` close on them, and leaving tabs the user opens right after a call), and leaves
 * Chrome running after `browser_close`, the idle limit and the server's exit.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const exe = chromeExecutable() ?? "chrome";

const USER_PAGE = "data:text/html,<title>User tab</title><p>the user's own page</p>";

let sb: Sandbox;
let chrome: ChildProcess | undefined;
const running: StdioClientTransport[] = [];
const watchers: Browser[] = [];

beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  for (const b of watchers.splice(0)) await b.close().catch(() => {});
  chrome?.kill("SIGKILL");
  chrome = undefined;
  await stopSandboxProcesses(sb.home);
  sb.cleanup();
});

/** The env of a process this test starts: everything it writes under HOME lands in the sandbox. */
function sandboxEnv(): NodeJS.ProcessEnv {
  return { ...sb.env, XDG_CONFIG_HOME: join(sb.home, ".config"), XDG_CACHE_HOME: join(sb.home, ".cache") };
}

/**
 * The "user's" Chrome: headless, a throwaway profile, remote debugging on a free port. With
 * `downloads`, the profile saves downloads there without asking, as a person's Chrome would save
 * them in their download folder.
 */
async function startUserChrome(downloads?: string): Promise<string> {
  const dir = join(sb.home, "user-chrome");
  if (downloads) {
    mkdirSync(join(dir, "Default"), { recursive: true });
    const download = { default_directory: downloads, prompt_for_download: false, directory_upgrade: true };
    writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ download }));
  }
  // The sandbox HOME and XDG dirs: Chrome writes crash reports and the font cache under them.
  chrome = spawnChrome(
    exe,
    dir,
    ["--headless=new", "--disable-popup-blocking", "--remote-debugging-port=0", USER_PAGE],
    sandboxEnv(),
  );
  // Chrome creates the file before it writes the port and path into it: wait for both.
  await resolveAttachEndpoint({ kind: "dir", dir }, sandboxEnv(), process.platform, 20_000);
  return dir;
}

/**
 * A second CDP client that watches the Chrome's tabs, as the user's own view of it. Without
 * Playwright's defaults, so Chrome's own download settings stay as they are.
 */
async function watch(dir: string): Promise<Browser> {
  const endpoint = await resolveAttachEndpoint({ kind: "dir", dir });
  const browser = await playwright().chromium.connectOverCDP(endpoint, { noDefaults: true });
  watchers.push(browser);
  return browser;
}

const urls = (b: Browser) =>
  b
    .contexts()[0]!
    .pages()
    .map((p) => p.url());

async function start(args: string[], env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, ...args],
    env: { ...(sandboxEnv() as Record<string, string>), ...env },
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const client = new Client({ name: "attach-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError ?? false, textOf(res)).toBe(false);
  return textOf(res);
}

/**
 * A local site whose page can close its own tab: a page may close only a tab a script opened, so
 * `/agent` opens `/closer`, whose button calls `window.close()`. Returns its origin.
 */
async function closerSite(): Promise<string> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/agent")
      res.end(
        `<title>Agent</title><button onclick="window.open('/closer')" style="position:fixed;inset:0">Open</button>`,
      );
    else res.end(`<title>Closer</title><button onclick="window.close()" style="position:fixed;inset:0">Close</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The steps the agent takes on `closerSite` in the person's Chrome. */
function closerSteps(client: Client, user: Browser, base: string) {
  const ref = async (name: string) => {
    const snap = await call(client, "browser_snapshot");
    return new RegExp(`button "${name}"[^\\n]*\\[ref=([^\\]]+)\\]`).exec(snap)![1]!;
  };
  const click = async (name: string) => await call(client, "browser_click", { element: name, target: await ref(name) });
  return {
    ref,
    click,
    /** From the agent's page in the last tab: opens the closer and selects it. */
    openCloser: async () => {
      await click("Open");
      expect(await waitFor(() => urls(user).includes(`${base}/closer`), 10_000)).toBe(true);
      const list = await call(client, "browser_tabs", { action: "list" });
      await call(client, "browser_tabs", { action: "select", index: Number(/^- (\d+):.*\/closer\)/m.exec(list)![1]) });
    },
  };
}

describe.skipIf(reason)(`attach mode with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  it("works in a tab of its own and leaves the user's tab and Chrome alone on browser_close", async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir]);

    const tabs = await call(client, "browser_tabs", { action: "list" });
    expect(tabs).toContain("User tab");
    expect(tabs).toMatch(/\(current\) \[\]\(about:blank\)/);

    await call(client, "browser_navigate", { url: pages.url("<title>Agent</title><p>agent page</p>") });
    expect(urls(user)).toContain(USER_PAGE);
    expect(urls(user).some((u) => u.includes("Agent"))).toBe(true);

    await call(client, "browser_close");
    expect(await waitFor(() => !urls(user).some((u) => u.includes("Agent")), 10_000)).toBe(true);
    expect(urls(user)).toEqual([USER_PAGE]);
    expect(alive(chrome!.pid!)).toBe(true);
  }, 90_000);

  it("closes only its own tabs at the idle limit and on exit, and Chrome keeps running", async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir], { TURNO_BROWSER_IDLE: "2s" });
    await call(client, "browser_navigate", { url: pages.url("<title>Agent</title>a") });
    expect(urls(user)).toHaveLength(2);
    expect(await waitFor(() => urls(user).length === 1, 15_000)).toBe(true);
    expect(urls(user)).toEqual([USER_PAGE]);

    // The next call attaches again with a fresh tab of its own.
    await call(client, "browser_navigate", { url: pages.url("<title>Again</title>b") });
    expect(urls(user)).toHaveLength(2);
    await running.pop()!.close();
    expect(await waitFor(() => urls(user).length === 1, 15_000)).toBe(true);
    expect(alive(chrome!.pid!)).toBe(true);
  }, 90_000);

  it("refuses closing the person's tabs, and says when a selected tab is theirs", async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir]);
    expect(await call(client, "browser_tabs", { action: "list" })).toMatch(/- 0: .*User tab/);

    const byIndex = await client.callTool({ name: "browser_tabs", arguments: { action: "close", index: 0 } });
    expect(byIndex.isError).toBe(true);
    expect(textOf(byIndex)).toMatch(/Tab 0 .* is one of the person's own tabs.*Ask the person to close it/s);

    const selected = await call(client, "browser_tabs", { action: "select", index: 0 });
    expect(selected).toMatch(/Tab 0 is one of the person's own tabs, not one the agent opened/);
    // Selected, it is the current tab: closing it without an index is refused too, and in a batch.
    const current = await client.callTool({ name: "browser_tabs", arguments: { action: "close" } });
    expect(current.isError).toBe(true);
    expect(textOf(current)).toMatch(/The current tab .* is one of the person's own tabs/);
    const batch = await client.callTool({
      name: "browser_batch",
      arguments: { actions: [{ tool: "browser_tabs", arguments: { action: "close", index: 0 } }] },
    });
    expect(batch.isError).toBe(true);
    expect(textOf(batch)).toMatch(/one of the person's own tabs/);
    expect(urls(user)).toContain(USER_PAGE);

    // A tab the agent opened closes as before.
    await call(client, "browser_tabs", { action: "new" });
    const before = urls(user).length;
    const list = await call(client, "browser_tabs", { action: "list" });
    const last = Math.max(...[...list.matchAll(/^- (\d+):/gm)].map((m) => Number(m[1])));
    await call(client, "browser_tabs", { action: "close", index: last });
    expect(await waitFor(() => urls(user).length === before - 1, 10_000)).toBe(true);
    expect(urls(user)).toContain(USER_PAGE);
  }, 90_000);

  it("refuses closePrevious on a click: the tab it comes from can be the person's", async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir]);
    const page = pages.url(`<title>Agent</title><button onclick="window.open('about:blank')">Open</button>`);
    await call(client, "browser_navigate", { url: page });
    const target = /button "Open" \[ref=(\w+)\]/.exec(await call(client, "browser_snapshot"))![1]!;
    const before = urls(user).length;
    const res = await client.callTool({
      name: "browser_click",
      arguments: { target, follow: true, closePrevious: true },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/closePrevious is refused in attach mode: .* turno never closes those/);
    // Refused before the click: nothing opened, and the person's tab is there.
    expect(urls(user)).toHaveLength(before);
    expect(urls(user)).toContain(USER_PAGE);
  }, 90_000);

  it("does not work in the person's tab that became current when its own tab closed, until it selects it", async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir]);
    await call(client, "browser_tabs", { action: "close" });
    const res = await client.callTool({
      name: "browser_navigate",
      arguments: { url: pages.url("<title>Agent</title>a") },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/current tab .* is one of the person's own tabs.*browser_tabs new/s);
    // turno's own tools that act on the current page wait for a select too.
    const login = await client.callTool({ name: "browser_login", arguments: { site: "example" } });
    expect(login.isError).toBe(true);
    expect(textOf(login)).toMatch(/browser_login is refused: the current tab .* is one of the person's own tabs/);
    expect(urls(user)).toEqual([USER_PAGE]);

    await call(client, "browser_tabs", { action: "new" });
    await call(client, "browser_navigate", { url: pages.url("<title>Agent</title>b") });
    expect(urls(user)).toContain(USER_PAGE);
    await call(client, "browser_tabs", { action: "select", index: 0 });
    expect(await call(client, "browser_snapshot")).toContain("the user's own page");
  }, 90_000);

  it("shows nothing of the person's tab that became current when a page closed the agent's tab", async () => {
    const base = await closerSite();
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    // Whole snapshots: the agent's page is read again after the closer, unchanged.
    const client = await start(["--attach", dir], { TURNO_BROWSER_SNAPSHOT: "full" });
    const { click, openCloser } = closerSteps(client, user, base);

    // Tabs: the person's, the agent's, the closer. The tab now current is the agent's: shown as before.
    await call(client, "browser_navigate", { url: `${base}/agent` });
    await openCloser();
    const toOwn = await click("Close");
    expect(toOwn).toMatch(/### Page\n- Page URL: http:\/\/127\.0\.0\.1:\d+\/agent\n- Page Title: Agent/);
    expect(toOwn).toContain("### Snapshot");
    expect(toOwn).not.toContain("The agent's tab closed");

    // Tabs: the person's, the closer. The tab now current is the person's, which the agent never
    // selected: nothing of it is shown.
    await openCloser();
    await call(client, "browser_tabs", { action: "close", index: 1 });
    const toPerson = await click("Close");
    expect(await waitFor(() => urls(user).length === 1, 10_000)).toBe(true);
    expect(toPerson).toMatch(
      /The agent's tab closed, and the tab now current \(tab 0\) is one of the person's own tabs/,
    );
    expect(toPerson).not.toMatch(/### (Page|Snapshot)\n/);
    expect(toPerson).not.toContain("User tab");
    // Said once: the tab list after it shows the tabs without the note again.
    expect(await call(client, "browser_tabs", { action: "list" })).not.toContain("The agent's tab closed");
    // Once a tab of the agent's is current again, the next close onto the person's tab says it again.
    await call(client, "browser_tabs", { action: "new", url: `${base}/agent` });
    await openCloser();
    await call(client, "browser_tabs", { action: "close", index: 1 });
    expect(await click("Close")).toMatch(/The agent's tab closed, and the tab now current \(tab 0\)/);
    // The snapshot upstream wrote of the person's tab is removed too.
    const snapshots = join(sb.home, ".playwright-mcp");
    for (const f of readdirSync(snapshots))
      expect(readFileSync(join(snapshots, f), "utf8"), f).not.toContain("the user's own page");
    expect(urls(user)).toEqual([USER_PAGE]);
  }, 90_000);

  it("tells the agent through browser_batch and browser_replay that its tab closed onto the person's", async () => {
    const base = await closerSite();
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const id = "attach-note";
    const at = new Date().toISOString();
    const target = { description: "Close", locators: [{ kind: "css" as const, selector: "button" }] };
    const step = { tool: "browser_click", args: { element: "Close" }, targets: { target } };
    writeFlow(
      id,
      { version: 1, name: "close", identity: id, created: at, updated: at, params: [], steps: [step] },
      sandboxEnv(),
    );
    const client = await start(["--identity", id, "--attach", dir]);
    const { ref, openCloser } = closerSteps(client, user, base);
    const said = /The agent's tab closed, and the tab now current \(tab 0\) is one of the person's own tabs/;
    /** Tabs: the person's, the closer (current). Its Close button closes it onto the person's tab. */
    const onlyCloser = async () => {
      await openCloser();
      await call(client, "browser_tabs", { action: "close", index: 1 });
    };

    // A batch step's result says it; the batch passes it on.
    await call(client, "browser_navigate", { url: `${base}/agent` });
    await onlyCloser();
    const batch = await call(client, "browser_batch", {
      actions: [{ tool: "browser_click", arguments: { element: "Close", target: await ref("Close") } }],
    });
    expect(await waitFor(() => urls(user).length === 1, 10_000)).toBe(true);
    expect(batch).toMatch(new RegExp(`### Note\\n${said.source}`));
    expect(batch.split("The agent's tab closed").length).toBe(2);
    expect(batch).not.toContain("User tab");
    expect(await call(client, "browser_tabs", { action: "list" })).not.toContain("The agent's tab closed");

    // A replay keeps only each step's outcome: its result says it all the same.
    await call(client, "browser_tabs", { action: "new", url: `${base}/agent` });
    await onlyCloser();
    const replay = await call(client, "browser_replay", { flow: "close", snapshot: false });
    expect(await waitFor(() => urls(user).length === 1, 10_000)).toBe(true);
    expect(replay).toMatch(said);
    expect(replay).not.toContain("User tab");
    expect(await call(client, "browser_tabs", { action: "list" })).not.toContain("The agent's tab closed");
    expect(urls(user)).toEqual([USER_PAGE]);
  }, 90_000);

  it("closes the agent's tabs and popups, and leaves tabs the person opens right after a call", async () => {
    const server = createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (req.url === "/agent")
        res.end(
          `<title>Agent</title><button onclick="window.open('/popup')" style="position:fixed;inset:0">Open</button>`,
        );
      else if (req.url === "/popup") res.end("<title>Popup</title>agent popup");
      else res.end("<title>Person</title>the person's page");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir]);
    await call(client, "browser_navigate", { url: `${base}/agent` });
    const ref = /button "Open" \[ref=([^\]]+)\]/.exec(await call(client, "browser_snapshot"))![1]!;
    await call(client, "browser_click", { element: "Open", target: ref });
    expect(await waitFor(() => urls(user).includes(`${base}/popup`), 10_000)).toBe(true);
    await call(client, "browser_tabs", { action: "new", url: `${base}/agent?new` });

    // Within the 2 s after that call: a tab with no opener, and one opened from the person's tab.
    const context = user.contexts()[0]!;
    const own = await context.newPage();
    await own.goto(`${base}/person-new`);
    const userPage = context.pages().find((p) => p.url() === USER_PAGE)!;
    await userPage.evaluate((url) => void window.open(url), `${base}/person-popup`);
    expect(await waitFor(() => urls(user).includes(`${base}/person-popup`), 10_000)).toBe(true);

    await call(client, "browser_close");
    expect(await waitFor(() => !urls(user).some((u) => u.includes("/agent") || u.includes("/popup")), 10_000)).toBe(
      true,
    );
    expect(urls(user).sort()).toEqual([USER_PAGE, `${base}/person-new`, `${base}/person-popup`].sort());
    expect(alive(chrome!.pid!)).toBe(true);
  }, 90_000);

  it("leaves the downloads, file chooser and console of the person's tabs alone, and reports its own downloads", async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/file/")) {
        res.setHeader("content-type", "application/octet-stream");
        res.setHeader("content-disposition", `attachment; filename="${req.url.slice(6)}.txt"`);
        res.end("file body");
        return;
      }
      if (req.url?.startsWith("/missing")) {
        res.statusCode = 404;
        res.end();
        return;
      }
      // Chrome logs each failed image load to the page's console.
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (req.url === "/agent") res.end(`<title>Agent</title><img src="/missing-agent"><a href="/file/agent">Get</a>`);
      else
        res.end(
          `<title>Person</title><img src="/missing${req.url}"><input type="file" oncancel="document.title='cancelled'"><a id="get" href="/file/person">Get</a>`,
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const downloads = join(sb.home, "person-downloads");
    const dir = await startUserChrome(downloads);
    const user = await watch(dir);
    // A tab of the person's open before the agent connects, whose console Chrome already holds,
    // and one they open while it is connected; then a call of the agent's in its own tab.
    const early = await user.contexts()[0]!.newPage();
    await early.goto(`${base}/person-early`);
    const client = await start(["--attach", dir]);
    await call(client, "browser_tabs", { action: "list" });
    const person = await user.contexts()[0]!.newPage();
    await person.goto(`${base}/person`);
    await call(client, "browser_navigate", { url: `${base}/agent` });

    // Their download lands in their download folder under its own name.
    await person.click("#get");
    expect(await waitFor(() => existsSync(join(downloads, "person.txt")), 10_000)).toBe(true);
    // Their file choosers open (headless Chrome cancels them at once), rather than waiting for the agent.
    for (const page of [early, person]) {
      await page.click("input[type=file]");
      await page.waitForFunction(() => document.title === "cancelled", undefined, { timeout: 10_000 });
    }

    // The agent's own downloads go there too, and its results say so.
    const ref = /link "Get" \[ref=([^\]]+)\]/.exec(await call(client, "browser_snapshot"))![1]!;
    const clicked = await call(client, "browser_click", { element: "Get", target: ref });
    expect(clicked).toMatch(
      /### Downloads\n- "agent\.txt" from http:\/\/127\.0\.0\.1:\d+\/file\/agent\n.*chrome:\/\/downloads/,
    );
    expect(await waitFor(() => existsSync(join(downloads, "agent.txt")), 10_000)).toBe(true);
    const navigated = await call(client, "browser_navigate", { url: `${base}/file/direct` });
    expect(navigated).toMatch(/### Downloads\n- "direct\.txt" from /);

    // The console log has the agent's tab and nothing of the person's; no download was copied.
    const output = join(sb.home, ".playwright-mcp");
    const files = readdirSync(output);
    expect(files.filter((f) => f.startsWith("download"))).toEqual([]);
    const logs = files.filter((f) => f.startsWith("console")).map((f) => readFileSync(join(output, f), "utf8"));
    expect(logs.join("\n")).toContain("/missing-agent");
    expect(logs.join("\n")).not.toContain("/missing/person");
  }, 90_000);

  it("says in the result that the page's own site refused a fetch, not for the person's tabs, and logs nothing", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/api/items") res.writeHead(403, { "cf-mitigated": "challenge" }).end("{}");
      else res.writeHead(200, { "content-type": "text/html" }).end("<title>App</title>app");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = await startUserChrome();
    // On Linux a notify-send of the test's own writes down each notification.
    const [bin, sent, linux] = [join(sb.home, "bin"), join(sb.home, "notified"), process.platform === "linux"];
    mkdirSync(bin);
    writeFileSync(join(bin, "notify-send"), `#!/bin/sh\necho "$@" >> "${sent}"\n`, { mode: 0o755 });
    const on: Record<string, string> = linux ? { TURNO_BROWSER_NOTIFY: "on", PATH: `${bin}:${process.env.PATH}` } : {};
    const client = await start(["--identity", "own", "--attach", dir], on);
    await call(client, "browser_navigate", { url: `${base}/app` });
    // The same block in a tab of the person's first: it neither counts nor takes the agent's own notification.
    const mine = await (await watch(dir)).contexts()[0]!.newPage();
    await mine.goto(`${base}/mine`);
    await mine.evaluate(() => fetch("/api/items"));
    const res = await call(client, "browser_evaluate", { function: `() => fetch("/api/items").then((r) => r.status)` });
    expect(res).toContain(
      "### Challenge\nA request of this page to 127.0.0.1/api/items got 403 from cloudflare's block.",
    );
    if (linux) expect(await waitFor(() => existsSync(sent), 10_000)).toBe(true);
    if (linux) expect(readFileSync(sent, "utf8")).toContain("127.0.0.1 blocks this browser.");
    const index = Number(/^- (\d+):.*\/mine/m.exec(await call(client, "browser_tabs", { action: "list" }))![1]);
    expect(await call(client, "browser_tabs", { action: "select", index })).not.toContain("### Challenge");
    expect(existsSync(reputationPath("own", sandboxEnv()))).toBe(false);
  }, 60_000);

  it("refuses browser_run_code_unsafe in the user's browser", async () => {
    const dir = await startUserChrome();
    const client = await start(["--attach", dir]);
    const res = await client.callTool({ name: "browser_run_code_unsafe", arguments: { code: "async () => 1" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/refused in attach mode/);
  }, 60_000);

  // The user's tab opens a page of its origin and a blank window before turno attaches, and a
  // script in `tab` writes into `into`. With `chain` that page opens the window, and with `closed`
  // it then closes once turno attached; with `page` the window is a page of the origin, Keep. With
  // `held`, the user's own tab, of no origin (`data:`), shows a dialog as the script runs.
  const blankWindow = async (
    env: Record<string, string>,
    tab = "Other",
    into = 'window.open("", "keep")',
    layout: "sibling" | "chain" | "closed" | "page" | "orphaned" = "sibling",
    held = false,
  ) => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const opener = await user.contexts()[0]!.newPage();
    await opener.goto(pages.url("<title>Opener</title>"));
    if (layout === "sibling" || layout === "orphaned") await opener.evaluate(() => void window.open("", "keep"));
    if (layout === "page")
      await opener.evaluate((url) => void window.open(url, "keep"), pages.url("<title>Keep</title>"));
    await opener.evaluate((url) => void window.open(url, "other"), pages.url("<title>Other</title>"));
    expect(await waitFor(() => urls(user).some((u) => u.includes("Other")), 10_000)).toBe(true);
    const other = user
      .contexts()[0]!
      .pages()
      .find((p) => p.url().includes("Other"))!;
    if (layout === "chain" || layout === "closed") await other.evaluate(() => void window.open("", "keep"));
    if (layout === "page") expect(await waitFor(() => urls(user).some((u) => u.includes("Keep")), 10_000)).toBe(true);
    if (layout === "orphaned") await opener.close();
    const client = await start(["--attach", dir], env);
    if (layout === "closed") {
      await call(client, "browser_tabs", { action: "list" });
      await other.close();
    }
    const list = await call(client, "browser_tabs", { action: "list" });
    await call(client, "browser_tabs", {
      action: "select",
      index: Number(new RegExp(`^- (\\d+):.*${tab}`, "m").exec(list)![1]),
    });
    const token = randomBytes(24).toString("base64url");
    if (held) {
      const own = user
        .contexts()[0]!
        .pages()
        .find((p) => p.url() === USER_PAGE)!;
      let shown = false;
      own.on("dialog", () => void (shown = true));
      await own.evaluate(() => void setTimeout(() => alert("hold"), 0));
      expect(await waitFor(() => shown, 10_000)).toBe(true);
    }
    const kept = await call(client, "browser_evaluate", {
      function: `() => { ${into}.sessionStorage.setItem("session", ${JSON.stringify(token)}); return "value:" + ${JSON.stringify(token)}; }`,
    });
    expect(kept).not.toContain(token);
    expect(kept).toContain("value:[masked]");
  };
  it(
    "reads, after a script, a blank window of the user's that shares an opener with the tab it runs in",
    () => blankWindow({}),
    90_000,
  );
  it(
    "reads, after a script, a blank window of the user's while the user's own tab, of no origin, shows a dialog",
    () => blankWindow({}, "Other", 'window.open("", "keep")', "sibling", true),
    90_000,
  );
  it(
    "reads, after a script, a blank window of the user's whose opener closed before turno attached",
    () => blankWindow({}, "Other", 'window.open("", "keep")', "orphaned"),
    90_000,
  );
  // After turno attached, a tab of the person's (one history entry, so its script may close it)
  // opens a window and closes at once: Chrome reports the window's opener only as it creates it.
  it("reads, after a script, a window of the user's whose opener closed as it opened it", async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    await (await user.newBrowserCDPSession()).send("Target.createTarget", { url: pages.url("<title>Root</title>") });
    await waitFor(() => urls(user).some((u) => u.includes("Root")), 10_000);
    const root = user
      .contexts()[0]!
      .pages()
      .find((p) => p.url().includes("Root"))!;
    await root.waitForLoadState();
    await root.evaluate((url) => void window.open(url, "other"), pages.url("<title>Other</title>"));
    await waitFor(() => urls(user).some((u) => u.includes("Other")), 10_000);
    const client = await start(["--attach", dir]);
    await call(client, "browser_tabs", { action: "list" });
    await root
      .evaluate((url) => {
        window.open(url, "keep");
        window.close();
      }, pages.url("<title>Keep</title>"))
      .catch(() => {});
    expect(await waitFor(() => urls(user).some((u) => u.includes("Keep")), 10_000)).toBe(true);
    const token = randomBytes(24).toString("base64url");
    const keep = user
      .contexts()[0]!
      .pages()
      .find((p) => p.url().includes("Keep"))!;
    await keep.evaluate((v) => sessionStorage.setItem("kept", v), token);
    const list = await call(client, "browser_tabs", { action: "list" });
    await call(client, "browser_tabs", { action: "select", index: Number(/^- (\d+):.*Other/m.exec(list)![1]) });
    const read = await call(client, "browser_evaluate", {
      function: `() => window.open("", "keep").sessionStorage.getItem("kept")`,
    });
    expect(read).not.toContain(token);
    expect(read).toContain("[masked]");
  }, 90_000);
  // A page whose target the browser does not tell (a busy machine) counts as linked, and so does one
  // whose chain of openers passes through such a page, also once that page closed.
  it.each([
    ["every page's", { TURNO_TEST_UNTOLD: "*" }, "Other", 'window.open("", "keep")', "sibling"],
    ["the script page's alone, writing into its opener,", { TURNO_TEST_UNTOLD: "Other" }, "Other", "opener", "sibling"],
    [
      "the window's alone, a page of the origin,",
      { TURNO_TEST_UNTOLD: "Keep" },
      "Other",
      'window.open("", "keep")',
      "page",
    ],
    [
      "the middle page's, of the opener, the page and the window it opened,",
      { TURNO_TEST_UNTOLD: "Other" },
      "Opener",
      'window.open("", "keep")',
      "chain",
    ],
    [
      "the middle page's, which closed, of the opener, the page and the window it opened,",
      { TURNO_TEST_UNTOLD: "Other" },
      "Opener",
      'window.open("", "keep")',
      "closed",
    ],
  ] as const)(
    "reads the window also when the browser does not tell %s target",
    (_, env, tab, into, layout) => blankWindow(env, tab, into, layout),
    90_000,
  );

  it("plays human-like input in its own tab", async () => {
    const dir = await startUserChrome();
    const client = await start(["--attach", dir, "--humanize", "light"]);
    await call(client, "browser_navigate", {
      url: pages.url(`<title>Agent</title><button onclick="document.title='clicked'">Go</button>`),
    });
    const ref = /button "Go" \[ref=([^\]]+)\]/.exec(await call(client, "browser_snapshot"))![1]!;
    await call(client, "browser_click", { element: "Go", target: ref });
    expect(await call(client, "browser_evaluate", { function: "() => document.title" })).toContain('"clicked"');
  }, 60_000);

  it('refuses "sharing": "tabs" in the user\'s browser, before connecting', async () => {
    const dir = await startUserChrome();
    const user = await watch(dir);
    await waitFor(() => urls(user).includes(USER_PAGE), 10_000);
    const client = await start(["--attach", dir, "--sharing", "tabs"]);
    const res = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/does not go with attach mode/);
    expect(urls(user)).toEqual([USER_PAGE]);
  }, 60_000);

  it("says how to turn remote debugging on when no Chrome listens", async () => {
    const client = await start(["--attach", join(sb.home, "no-chrome")]);
    const res = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/chrome:\/\/inspect\/#remote-debugging/);
  }, 30_000);
});
