import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BackgroundSession,
  backgroundTabs,
  openBackgroundSession,
  startBackground,
  stopBackground,
} from "../src/client.js";
import { startedChromePid } from "../src/lifecycle.js";
import { serverViews } from "../src/runtime-stats.js";
import { writeIdentitySettings } from "../src/settings.js";
import { htmlPages } from "./helpers/html-pages.js";
import { alive, chromeUnavailable, popupConfig, stopSandboxProcesses, waitFor } from "./helpers/chrome.js";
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

    // Playwright keeps a browser's Unix socket under the system's temporary folder and refuses a
    // path over 103 bytes; the server is given a short private folder for it (`playwright-sockets.ts`).
    it.skipIf(process.platform === "win32")(
      "starts with a short socket folder when TMPDIR is long, and answers a tool call",
      async () => {
        const tmp = join(sb.home, "t".repeat(Math.max(8, 70 - sb.home.length - 1)));
        mkdirSync(tmp);
        expect(tmp.length).toBeGreaterThan(62);
        // Not ours to remove when it was there before: another turno-browser may be using it.
        const shared = `/tmp/turno-${process.getuid!()}`;
        const existed = existsSync(shared);
        try {
          const session = await openBackgroundSession(ID, {
            env: { ...env, TMPDIR: tmp },
            start: { bin, args: ["--headless"] },
          });
          await go(session, "long");
          expect(await titleOf(session)).toBe("long");
          await session.end();
          expect(await stopBackground(ID, { env })).toBe(true);
        } finally {
          // rmdir, not rm -r: a folder something else put files in stays.
          if (!existed)
            for (const dir of [join(shared, "browser"), shared]) {
              try {
                rmdirSync(dir);
              } catch {
                /* not made, or not empty */
              }
            }
        }
      },
      90_000,
    );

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
      const value = "012a".repeat(6);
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

    it("do uploads, drops and writes files in each session's own folder", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = async (cwd: string, ...args: string[]) =>
        (
          await promisify(execFile)(process.execPath, [cli, ...args], {
            cwd,
            env: { ...env, TURNO_NO_INPUT: "1", TURNO_SESSION_PID: String(process.pid) },
            timeout: 30000,
          })
        ).stdout;
      await run(sb.home, "add", ID);
      writeIdentitySettings(ID, { sharing: "tabs" }, env);
      await run(sb.home, "background", "start", ID, "--headless");
      const url = pages.url(`<input type=file onchange="this.files[0].text().then(t=>document.title=t)">
        <button ondragover="event.preventDefault()" ondrop="event.preventDefault();event.dataTransfer.files[0].text().then(t=>document.title='drop'+t)">Drop</button>`);
      const folders = ["Downloads", "project"];
      const call = (folder: string, tool: string, args: object = {}) =>
        run(
          join(sb.home, folder),
          "do",
          ID,
          "call",
          tool,
          "--session",
          folder.toLowerCase(),
          "--args",
          JSON.stringify(args),
        );
      for (const folder of folders) {
        sb.write(join(folder, "in.txt"), folder);
        await call(folder, "browser_navigate", { url });
      }
      for (const folder of folders) {
        await call(folder, "browser_snapshot");
        expect(await call(folder, "browser_hover", { target: "button" })).toContain("did not change since");
        await call(folder, "browser_click", { target: "input" });
        await call(folder, "browser_file_upload", { paths: ["in.txt"] });
        expect(await call(folder, "browser_snapshot")).toContain("Page Title: " + folder);
        await call(folder, "browser_drop", { target: "button", paths: ["in.txt"] });
        expect(await call(folder, "browser_snapshot")).toContain("drop" + folder);
        await call(folder, "browser_network_requests", { filename: "requests.txt" });
        expect(existsSync(join(sb.home, folder, "requests.txt"))).toBe(true);
        await call(folder, "browser_pdf_save", { filename: "out.pdf" });
        expect(
          readFileSync(join(sb.home, folder, "out.pdf"))
            .subarray(0, 4)
            .toString(),
        ).toBe("%PDF");
      }
      await run(sb.home, "do", ID, "open", url);
      await run(sb.home, "do", ID, "pdf", "--out", "local.pdf");
      expect(readFileSync(join(sb.home, "local.pdf")).subarray(0, 4).toString()).toBe("%PDF");
    }, 90000);

    it("do open --wait-server waits for a server that starts after the first try", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const tb = (...args: string[]) =>
        promisify(execFile)(process.execPath, [cli, ...args], {
          env: { ...env, TURNO_NO_INPUT: "1" },
          timeout: 60_000,
        });
      await tb("add", ID);
      await tb("background", "start", ID, "--headless");
      await tb("do", ID, "open", "about:blank"); // Chrome is up: the first try below is refused at once
      const server = createServer((_req, res) => res.end("<title>late</title>"));
      // The port stays free for 1.5 s. Taken from the ephemeral range (listen(0)), another socket
      // could answer on it meanwhile with no HTTP (net::ERR_INVALID_HTTP_RESPONSE, which is not
      // retried): another process's listen(0) handed the freed port, or one of Chrome's own tries
      // given it as its source port, which connects to itself and reads back its own request. A port
      // below the default ephemeral ranges (Linux 32768, macOS and Windows 49152) is handed out
      // neither way.
      const bindable = (at: number, host?: string) =>
        new Promise<boolean>((r) => {
          server.once("error", () => r(false));
          server.listen(at, host, () => server.close(() => r(true)));
        }).finally(() => server.removeAllListeners("error"));
      let port = 0;
      for (let tries = 0; !port; tries++) {
        if (tries === 50) throw new Error("no free port from 20000 to 29999 in 50 tries");
        const at = 20_000 + Math.floor(Math.random() * 10_000);
        // The wildcard address too: on macOS a loopback bind succeeds beside another process's
        // wildcard listener on the same port, which would then answer Chrome.
        if ((await bindable(at)) && (await bindable(at, "127.0.0.1"))) port = at;
      }
      const started = Date.now();
      const late = new Promise<void>((resolve, reject) =>
        setTimeout(() => {
          server.once("error", (e) => reject(new Error(`the late server could not listen on ${port}: ${e.message}`)));
          server.listen(port, "127.0.0.1", resolve);
        }, 1500),
      );
      const [, open] = await Promise.all([
        late,
        tb("do", ID, "open", `http://127.0.0.1:${port}/`, "--wait-server", "20s"),
      ]);
      server.close();
      expect(open.stdout).toContain("title: late");
      expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
    }, 90_000);
    it("do emulate lasts for the session: across pages and into a tab it moves to, and shows in do session", () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const tb = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], {
          env: { ...env, TURNO_NO_INPUT: "1" },
          encoding: "utf8",
          timeout: 60_000,
        });
      const media = () =>
        tb(
          "do",
          ID,
          "call",
          "browser_evaluate",
          "--arg",
          `function=() => ["(prefers-color-scheme: dark)", "(prefers-reduced-motion: reduce)", "(forced-colors: active)", "(prefers-contrast: more)"].map((q) => matchMedia(q).matches).join()`,
        ).stdout;
      expect(tb("add", ID).status).toBe(0);
      expect(tb("background", "start", ID, "--headless").status).toBe(0);
      tb("do", ID, "open", page("one"));
      // Chrome's own features come from the system: a Windows runner reports reduced motion.
      const own = /"((?:true|false)(?:,(?:true|false)){3})"/.exec(media())?.[1];
      expect(own).toBeDefined();
      expect(own).not.toBe("true,true,true,true");
      const [, , ownForced, ownContrast] = own!.split(",");
      const set = tb(
        "do",
        ID,
        "emulate",
        "--color-scheme",
        "dark",
        "--reduced-motion",
        "reduce",
        "--forced-colors",
        "active",
        "--contrast",
        "more",
      );
      expect(set.stdout).toContain(
        "emulating: color-scheme dark, reduced-motion reduce, forced-colors active, contrast more",
      );
      expect(media()).toContain('"true,true,true,true"');
      tb("do", ID, "open", page("two"));
      expect(media()).toContain('"true,true,true,true"');
      tb("do", ID, "emulate", "--forced-colors", "default", "--contrast", "default");
      expect(tb("do", ID, "session").stdout).toContain("emulating: color-scheme dark, reduced-motion reduce\n");
      expect(tb("do", ID, "tabs", "new", page("three")).stdout).toContain(
        "note: emulating: color-scheme dark, reduced-motion reduce",
      );
      expect(media()).toContain(`"true,true,${ownForced},${ownContrast}"`);
      expect(tb("do", ID, "emulate", "--color-scheme", "blue").stderr).toMatch(
        /--color-scheme takes light, dark, default, not "blue"/,
      );
      tb("do", ID, "end");
      // A new session starts with the browser's own media features.
      tb("do", ID, "open", page("four"));
      expect(media()).toContain(`"${own}"`);
      expect(tb("do", ID, "session").stdout).toContain("emulating: nothing (the browser's own media features)");
      // end gave the tab the session left back to the browser's own media features.
      const three = /(\d+): .*three/.exec(tb("do", ID, "tabs").stdout)?.[1];
      expect(tb("do", ID, "tabs", "select", three!).status).toBe(0);
      expect(media()).toContain(`"${own}"`);
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 120_000);

    it("do resize sets the session's tab's viewport, and the page reports the new size", () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const tb = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" });
      const size = () =>
        tb("do", ID, "call", "browser_evaluate", "--arg", "function=() => innerWidth + 'x' + innerHeight");
      expect(tb("add", ID).status).toBe(0);
      expect(tb("background", "start", ID, "--headless").status).toBe(0);
      tb("do", ID, "open", page("one"));
      expect(size().stdout).not.toContain('"900x700"');
      const resized = tb("do", ID, "resize", "900x700");
      expect(resized.status, resized.stderr).toBe(0);
      expect(size().stdout).toContain('"900x700"');
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 120_000);

    it("tabs new and select keep the media features of the launch that the session does not emulate", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      const media = () =>
        tb(
          "do",
          ID,
          "call",
          "browser_evaluate",
          "--arg",
          `function=() => ["(prefers-color-scheme: dark)", "(prefers-reduced-motion: reduce)"].map((q) => matchMedia(q).matches).join()`,
        ).stdout;
      expect(tb("add", ID).status).toBe(0);
      const config = join(env.HOME!, "dark.json");
      writeFileSync(config, JSON.stringify({ browser: { contextOptions: { colorScheme: "dark" } } }));
      await startBackground(ID, { env, bin, args: ["--headless", "--config", config] });
      tb("do", ID, "open", page("one"));
      // Dark from the --config; reduced motion is Chrome's own, which a Windows runner reports.
      const launch = /"true,(true|false)"/.exec(media())?.[0];
      expect(launch).toBeDefined();
      tb("do", ID, "tabs", "new", page("two"));
      expect(media()).toContain(launch!);
      tb("do", ID, "tabs", "select", "0");
      expect(media()).toContain(launch!);
      const reduce = launch === '"true,true"';
      tb("do", ID, "emulate", "--reduced-motion", reduce ? "no-preference" : "reduce");
      tb("do", ID, "tabs", "select", "1");
      expect(media()).toContain(`"true,${!reduce}"`);
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 120_000);

    it("do type --slowly --clear types into an emptied field, where --slowly alone keeps its text", () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      expect(tb("add", ID).status).toBe(0);
      expect(tb("background", "start", ID, "--headless").status).toBe(0);
      const value = () => tb("do", ID, "call", "browser_evaluate", "--arg", "function=() => q.value", "--result-only");
      tb("do", ID, "open", pages.url("<title>field</title><input id=q aria-label=Query value=old>"));
      expect(tb("do", ID, "type", "input#q", "new", "--slowly").status).toBe(0);
      // Before or after the old text, depending on where the click left the caret: it stays.
      expect(value().stdout.trim()).toMatch(/^"(oldnew|newold)"$/);
      expect(tb("do", ID, "type", "input#q", "new", "--slowly", "--clear").status).toBe(0);
      expect(value().stdout.trim()).toBe('"new"');
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 120_000);

    it("do --metrics prints what an action cost its tab: a 180 ms click handler is one long task", () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      expect(tb("add", ID).status).toBe(0);
      expect(tb("background", "start", ID, "--headless").status).toBe(0);
      // The page keeps its own list of its long tasks, to check the line against, in the DOM, where
      // a read from outside the page's own scripts sees it.
      const busy = pages.url(
        "<title>busy</title><script>const seen = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) seen.push([e.startTime, e.duration]); document.documentElement.dataset.longTasks = JSON.stringify(seen); }).observe({ type: 'longtask' });</script><button onclick='const t = Date.now(); while (Date.now() - t < 180);'>go</button>",
      );
      tb("do", ID, "open", busy);
      const ref = /button "go" \[ref=(\w+)\]/.exec(tb("do", ID, "snapshot").stdout)?.[1];
      const inPage = (fn: string) => {
        const read = tb("do", ID, "call", "browser_evaluate", "--arg", `function=${fn}`, "--result-only");
        expect(read.status, read.stderr).toBe(0);
        return JSON.parse(read.stdout);
      };
      const from = inPage("() => performance.now()") as number;
      const click = tb("do", ID, "click", ref!, "--metrics");
      expect(click.status).toBe(0);
      const cpu = click.stdout.split("\n").filter((l) => l.startsWith("cpu: "));
      expect(cpu).toHaveLength(3);
      expect(cpu[0]).toMatch(/^cpu: the tab: script (\d+) ms, layout \d+ ms, style \d+ ms$/);
      expect(Number(/script (\d+) ms/.exec(cpu[0]!)![1])).toBeGreaterThanOrEqual(170);
      // The page's long tasks since just before the click, and among them the handler's (the loop
      // ends a fraction of a millisecond short of 180 ms when its start fell mid-millisecond).
      const seen = (
        inPage("() => JSON.parse(document.documentElement.dataset.longTasks ?? '[]')") as [number, number][]
      ).filter(([start]) => start >= from);
      const handler = seen.find(([, duration]) => duration >= 175);
      expect(handler, JSON.stringify(seen)).toBeDefined();
      // The line counts at least one and its longest is at least the handler's. Its count is not
      // held to the page's, which also sees tasks before the click and after the measurement. It
      // is checked first, so a failure shows what was read.
      expect(cpu[1]).toMatch(/^cpu: long tasks: [1-9]\d*, longest \d+ ms/);
      const longest = Number(/longest (\d+) ms/.exec(cpu[1]!)![1]);
      expect(longest, JSON.stringify(seen)).toBeGreaterThanOrEqual(Math.round(handler![1]));
      expect(cpu[2]).toMatch(/^cpu: its renderer process, every tab in it: main thread busy \d+ ms, JS heap [+-]\d/);
      // The call's phases come with it (`_meta.timing`): the click's own time and the wait after it.
      const phase = (name: string) => Number(new RegExp(`\\b${name} (\\d+(?:\\.\\d)?) ms`).exec(click.stdout)?.[1]);
      expect(phase("action")).toBeGreaterThanOrEqual(0);
      expect(phase("settle")).toBeGreaterThanOrEqual(0);
      expect(tb("do", ID, "snapshot").stdout).not.toContain("cpu:");
      const json = JSON.parse(tb("do", ID, "snapshot", "--metrics", "--json").stdout);
      expect(json.cpu[1]).toBe("long tasks: none");
      expect(json.timing.action).toBeGreaterThanOrEqual(0);
      // A dialog holds the page: the action still runs and returns, unmeasured.
      tb("do", ID, "open", pages.url("<title>ask</title><button onclick='alert(1)'>ask</button>"));
      const ask = /button "ask" \[ref=(\w+)\]/.exec(tb("do", ID, "snapshot").stdout)?.[1];
      const unanswered = "cpu: not measured: the page did not answer within 2 s (a dialog holds it)";
      expect(tb("do", ID, "click", ask!, "--metrics").stdout).toContain(unanswered);
      expect(tb("do", ID, "call", "browser_handle_dialog", "--arg", "accept=true", "--metrics").stdout).toContain(
        unanswered,
      );
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 120_000);

    it("a session that ends leaves its tabs with the media features of the launch, in both sharing modes", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      const dark = (s: string) =>
        tb(
          "do",
          ID,
          "call",
          "browser_evaluate",
          "--session",
          s,
          "--arg",
          "function=() => matchMedia('(prefers-color-scheme: dark)').matches",
        ).stdout;
      expect(tb("add", ID).status).toBe(0);
      // A launch in dark (a --config's color scheme) stays dark after a session that emulated light.
      const config = join(env.HOME!, "dark.json");
      writeFileSync(config, JSON.stringify({ browser: { contextOptions: { colorScheme: "dark" } } }));
      const cases = [
        { sharing: "session", launch: [], emulate: "dark" },
        { sharing: "tabs", launch: [], emulate: "dark" },
        { sharing: "tabs", launch: ["--config", config], emulate: "light" },
      ] as const;
      for (const { sharing, launch, emulate } of cases) {
        writeIdentitySettings(ID, { sharing }, env);
        await startBackground(ID, { env, bin, args: ["--headless", ...launch] });
        tb("do", ID, "open", page(`left${sharing}`), "--session", "a");
        tb("do", ID, "call", "browser_emulate_media", "--arg", `colorScheme=${emulate}`, "--session", "a");
        expect(dark("a")).toContain(String(emulate === "dark"));
        expect(tb("do", ID, "end", "--session", "a").status).toBe(0);
        // "session": b takes the browser and a's tab with it; "tabs": b opens its own and selects a's.
        tb("do", ID, "open", page("other"), "--session", "b");
        if (sharing === "tabs") {
          const tabs = tb("do", ID, "tabs", "--session", "b").stdout;
          const left = /(\d+): [^\n]*\[lefttabs\]/.exec(tabs)?.[1];
          expect(tb("do", ID, "tabs", "select", left!, "--session", "b").status).toBe(0);
        }
        expect(dark("b"), `${sharing} ${launch.join(" ")}`).toContain(String(launch.length > 0));
        expect(tb("background", "stop", ID).status).toBe(0);
      }
    }, 150_000);

    it("resets a blank tab a session leaves when a session already waiting for it takes it", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      const dark = (s: string) =>
        tb(
          "do",
          ID,
          "call",
          "browser_evaluate",
          "--session",
          s,
          "--arg",
          "function=() => matchMedia('(prefers-color-scheme: dark)').matches",
        ).stdout;
      expect(tb("add", ID).status).toBe(0);
      writeIdentitySettings(ID, { sharing: "tabs", tabLocks: { wait: "20s" } }, env);
      await startBackground(ID, { env, bin, args: ["--headless"] });
      tb("do", ID, "open", page("base"), "--session", "a");
      expect(tb("do", ID, "tabs", "new", "--session", "a").status).toBe(0);
      // No evaluate in a's tab: one would make it a tab that started loading, which does not close.
      tb("do", ID, "call", "browser_emulate_media", "--arg", "colorScheme=dark", "--session", "a");
      tb("do", ID, "open", page("other"), "--session", "b");
      // b waits for a's blank tab; a ends meanwhile, and b takes it before the close that then skips it.
      const taking = promisify(execFile)(
        process.execPath,
        [cli, "do", ID, "tabs", "select", "1", "--session", "b"],
        run,
      );
      await new Promise((r) => setTimeout(r, 1000));
      expect(tb("do", ID, "end", "--session", "a").status).toBe(0);
      expect((await taking).stdout).toMatch(/1: \(current\)[^\n]*about:blank/);
      expect(dark("b")).toMatch(/### Result\nfalse\n/);
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 120_000);

    it("do emulate --cpu slows the session's tab down, through navigations, until default or end", () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      // A short loop can finish between throttle pauses. Measure work over many timer
      // ticks, keeping the result live and warming up again in each new document.
      const loop = `function=() => {
        let x = 1;
        function sample(ms) {
          const start = performance.now();
          let batches = 0, elapsed;
          do {
            for (let i = 0; i < 10000; i++) x = Math.imul(x, 1664525) + 1013904223 | 0;
            batches++;
            elapsed = performance.now() - start;
          } while (elapsed < ms);
          return elapsed / batches;
        }
        sample(100);
        const best = Math.min(sample(300), sample(300), sample(300));
        globalThis.loopResult = x;
        return best * 10000;
      }`;
      const took = () => {
        const result = tb("do", ID, "call", "browser_evaluate", "--arg", loop);
        expect(result.status, result.stderr).toBe(0);
        const time = Number(/### Result\n([\d.]+)/.exec(result.stdout)?.[1]);
        expect(time).toBeGreaterThan(0);
        return time;
      };
      expect(tb("add", ID).status).toBe(0);
      expect(tb("background", "start", ID, "--headless").status).toBe(0);
      // Each check compares two measurements taken one after the other. Chrome's throttle holds the
      // thread to 1/rate of a CPU, so a busy machine reads rate x f (f: the share it gets): 20, not 6.
      expect(tb("do", ID, "open", page("one")).status).toBe(0);
      const base = took();
      expect(tb("do", ID, "emulate", "--cpu", "20").stdout).toContain("emulating: cpu 20x slower");
      expect(tb("do", ID, "open", page("two")).status).toBe(0);
      let slowed = took();
      expect(slowed / base).toBeGreaterThan(2);
      expect(tb("do", ID, "session").stdout).toContain("emulating: cpu 20x slower");
      expect(tb("do", ID, "emulate", "--cpu", "default").stdout).toContain("emulating: nothing");
      expect(took()).toBeLessThan(slowed / 2);
      expect(tb("do", ID, "emulate", "--cpu", "20").stdout).toContain("emulating: cpu 20x slower");
      slowed = took();
      expect(tb("do", ID, "end").status).toBe(0);
      const two = /(\d+): [^\n]*\[two\]/.exec(tb("do", ID, "tabs").stdout)?.[1];
      expect(tb("do", ID, "tabs", "select", two!).status).toBe(0);
      expect(took()).toBeLessThan(slowed / 2);
      expect(tb("background", "stop", ID).status).toBe(0);
    }, 150_000);

    it("types a character the keyboard has no key for (é, ñ, ü) with do press and browser_press_key", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      expect(tb("add", ID).status).toBe(0);
      expect(tb("background", "start", ID, "--headless").status).toBe(0);
      expect(tb("do", ID, "open", pages.url("<title>keys</title><input aria-label='word' autofocus>")).status).toBe(0);
      for (const key of ["é", "n", "ñ"]) {
        const pressed = tb("do", ID, "press", key);
        expect(pressed.status, pressed.stdout + pressed.stderr).toBe(0);
      }
      const tool = tb("do", ID, "call", "browser_press_key", "--arg", "key=ü");
      expect(tool.status, tool.stdout + tool.stderr).toBe(0);
      expect(tb("do", ID, "snapshot").stdout).toMatch(/textbox "word"[^\n]*: énñü$/m);
      // A named key still presses as a key.
      expect(tb("do", ID, "press", "Backspace").status).toBe(0);
      expect(tb("do", ID, "snapshot").stdout).toMatch(/textbox "word"[^\n]*: énñ$/m);
      // Without a text field in focus the browser would drop it silently: the call says nothing was typed.
      tb("do", ID, "open", pages.url("<title>box</title><div id='box' tabindex='0' autofocus>box</div>"));
      const onBox = tb("do", ID, "press", "é");
      expect(onBox.status).not.toBe(0);
      expect(onBox.stderr).toContain(
        'Nothing was typed: "é" has no key on the keyboard, so it goes in as text, and div#box has the focus',
      );
      tb("do", ID, "open", pages.url("<title>bare</title><p>text</p>"));
      const bare = tb("do", ID, "call", "browser_press_key", "--arg", "key=ñ");
      expect(bare.status).not.toBe(0);
      expect(bare.stdout + bare.stderr).toContain("and no element has the focus, which takes no text");
      // A field in a same-origin frame or in a closed shadow root takes it: each copies its value to p#o.
      const copy = "oninput='parent.o.textContent=this.value'";
      for (const [field, focus] of [
        ["input in a frame", "f.contentDocument.getElementById('fi').focus()"],
        ["textarea in a frame", "f.contentDocument.getElementById('fta').focus()"],
        ["input in a closed shadow root", "xc.field.focus()"],
      ]) {
        const html = `<title>inner</title><p id='o'>none</p><iframe id='f' srcdoc="<input id='fi' type='foo' ${copy}><textarea id='fta' ${copy}></textarea>"></iframe><x-closed id='xc'></x-closed><script>customElements.define('x-closed', class extends HTMLElement { constructor() { super(); const i = document.createElement('input'); i.oninput = () => (o.textContent = i.value); this.attachShadow({ mode: 'closed' }).append(i); this.field = i; } }); addEventListener("load", () => ${focus});</script>`;
        tb("do", ID, "open", pages.url(html));
        const typed = tb("do", ID, "press", "é");
        expect(typed.status, `${field}: ${typed.stdout}${typed.stderr}`).toBe(0);
        expect(tb("do", ID, "snapshot").stdout, field).toMatch(/paragraph[^\n]*: é$/m);
      }
    }, 90_000);

    it("do click --follow moves the session to the tab the click opened, and --close-previous closes the one it left", async () => {
      const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli", "main.js");
      const run = { env: { ...env, TURNO_NO_INPUT: "1" }, encoding: "utf8" as const, timeout: 60_000 };
      const tb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], run);
      expect(tb("add", ID).status).toBe(0);
      await startBackground(ID, { env, bin, args: ["--headless", ...popupConfig(sb.home)] });
      const target = (title: string, script = "") => pages.url(`<title>${title}</title><p>${title} page</p>${script}`);
      // The linked tab opens a tab of its own 400 ms after "stay" is clicked in another: not the click's.
      const stray = `<script>new BroadcastChannel("s").onmessage = () => setTimeout(() => window.open("${target("stray")}"), 400)</script>`;
      const home = pages.url(
        `<title>home</title><a href="${target("linked", stray)}" target="_blank">link</a><button onclick="window.open('${target("scripted")}')">open</button><button onclick="new BroadcastChannel('s').postMessage(1)">stay</button>`,
      );
      // A button the last click focused reads `button "stay" [active] [ref=f1e4]`.
      const ref = (name: string) =>
        new RegExp(`"${name}"(?: \\[[^\\]]*\\])* \\[ref=(\\w+)\\]`).exec(tb("do", ID, "snapshot").stdout)?.[1] ?? "";
      const tabs = () => tb("tabs", ID).stdout.trim().split("\n");
      tb("do", ID, "open", home);
      // A link to a new tab: the session works there from then on.
      const linked = tb("do", ID, "click", ref("link"), "--follow");
      expect(linked.stdout).toMatch(/Now on tab 1 \(http[^)]+\), the tab the click opened/);
      expect(tb("do", ID, "read").stdout.trim()).toBe("linked page");
      // A script's window.open, leaving its opener closed behind it.
      expect(tb("do", ID, "call", "browser_tabs", "--args", '{"action":"select","index":0}').status).toBe(0);
      const scripted = tb("do", ID, "click", ref("open"), "--follow", "--close-previous");
      expect(scripted.stdout).toMatch(
        /Now on tab 2 [^\n]*\nClosed the tab the click came from \(http.*; the new one is tab 1\./,
      );
      expect(tb("do", ID, "read").stdout.trim()).toBe("scripted page");
      expect(tabs()).toHaveLength(2);
      // No tab of its own, though another tab opens one meanwhile: it says so, stays, and closes nothing.
      tb("do", ID, "open", home);
      const stayed = tb("do", ID, "click", ref("stay"), "--follow", "--close-previous");
      expect(stayed.stdout).toMatch(/No tab opened within 2 s of the click, so this session stays on tab 1 \(http/);
      expect(tabs().filter((t) => t.includes('"stray"'))).toHaveLength(1);
      expect(tabs()).toHaveLength(3);
      expect(tb("do", ID, "snapshot").stdout).toContain("title: home");
      expect(tb("do", ID, "click", ref("stay"), "--close-previous").stderr).toContain(
        "closePrevious goes with follow: true",
      );
    }, 120_000);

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
