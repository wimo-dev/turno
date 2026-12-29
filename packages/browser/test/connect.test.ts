import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { backgroundStatus, startBackground, stopBackground } from "../src/client.js";
import { extractConnect } from "../src/connect.js";
import { startedChromePid } from "../src/lifecycle.js";
import { htmlPages } from "./helpers/html-pages.js";
import { alive, chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

// Pages with given markup, each on an origin of its own.
const pages = await htmlPages();
afterAll(() => pages.close());

/**
 * `turno-browser-mcp --connect <id>`: a stdio MCP server that relays to the identity's background
 * server, so an agent that speaks only stdio works in the browser `turno-browser do` and other
 * agents use, instead of a second server it cannot start while the background one runs.
 */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const ID = "work";

let sb: Sandbox;
let env: NodeJS.ProcessEnv;
let stateRoot: string;
const bridges: StdioClientTransport[] = [];

beforeEach(() => {
  sb = sandbox();
  // A short state folder, so the Unix socket path fits.
  stateRoot = realpathSync(mkdtempSync(process.platform === "win32" ? join(tmpdir(), "tb-") : "/tmp/tb-"));
  env = { ...sb.env, TURNO_STATE_DIR: stateRoot };
});

afterEach(async () => {
  for (const t of bridges.splice(0)) await t.close().catch(() => {});
  await stopBackground(ID, { env }).catch(() => {});
  await stopSandboxProcesses(sb.home);
  rmSync(stateRoot, { recursive: true, force: true });
  sb.cleanup();
});

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

async function bridge(name: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--connect", ID, "--headless"],
    env: env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  bridges.push(transport);
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const page = (title: string) => pages.url(`<title>${title}</title><p>${title}</p>`);

async function titleOf(client: Client): Promise<string | undefined> {
  const res = await client.callTool({ name: "browser_snapshot", arguments: {} });
  return /- Page Title: (.*)/.exec(textOf(res))?.[1]?.trim();
}

describe("turno-browser-mcp --connect", () => {
  it("leaves connect and background flags after the separator alone", () => {
    const tail = ["--", "--connect=personal", "--background-idle=30m"];
    expect(extractConnect(tail)).toEqual({ rest: tail });
    expect(extractConnect(["--connect", ID, "--headless", ...tail])).toEqual({
      connect: ID,
      serverArgs: ["--headless"],
      rest: tail,
    });
  });

  it("needs an identity and takes only the flags of a server it starts", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8" });
    const bare = run("--connect");
    expect(bare.status).toBe(2);
    expect(bare.stderr).toContain("--connect needs an identity id");
    const mixed = run("--connect", ID, "--port", "8080");
    expect(mixed.status).toBe(2);
    expect(mixed.stderr).toContain("--connect takes only --headless and --background-idle <duration>");
    expect(run("--connect", ID, "--background-idle").stderr).toContain("--background-idle needs a duration");
    const bad = run("--connect", "../x");
    expect(bad.status).toBe(2);
  });

  it("starts the identity's background server when none runs, and lists its tools", async () => {
    expect(backgroundStatus(ID, { env })).toBeUndefined();
    const client = await bridge("agent");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("browser_navigate");
    expect(names).toContain("browser_batch");
    expect(backgroundStatus(ID, { env })?.pid).toBeGreaterThan(0);
  }, 60_000);
});

describe.skipIf(reason !== undefined)(
  reason ? `--connect with a real Chrome (skipped: ${reason})` : "--connect with a real Chrome",
  () => {
    it("relays to the running background server: each bridge its own tabs, one Chrome, and the server stays", async () => {
      const started = await startBackground(ID, { env, bin, args: ["--headless"] });
      const a = await bridge("agent-a");
      const b = await bridge("agent-b");
      for (const [client, title] of [
        [a, "alpha"],
        [b, "beta"],
      ] as const) {
        const res = await client.callTool({ name: "browser_navigate", arguments: { url: page(title) } });
        expect(res.isError ?? false, textOf(res)).toBe(false);
      }
      expect(await titleOf(a)).toBe("alpha");
      expect(await titleOf(b)).toBe("beta");
      const profile = join(sb.home, ".local", "share", "turno", "browser", "identities", ID);
      const chrome = startedChromePid(profile);
      expect(chrome !== undefined && alive(chrome)).toBe(true);

      // A bridge that exits ends its session; the server and its Chrome keep serving the other.
      await bridges.shift()?.close();
      expect(await titleOf(b)).toBe("beta");
      expect(backgroundStatus(ID, { env })?.pid).toBe(started.state.pid);
      expect(alive(chrome!)).toBe(true);
    }, 120_000);
    it("opens a new session on a new background server when the one it used exited", async () => {
      await startBackground(ID, { env, bin, args: ["--headless"] });
      const agent = await bridge("agent");
      const first = await agent.callTool({ name: "browser_navigate", arguments: { url: page("before") } });
      expect(first.isError ?? false, textOf(first)).toBe(false);
      const gone = backgroundStatus(ID, { env })!.pid;
      // As when it exits after its idle timeout.
      expect(await stopBackground(ID, { env })).toBe(true);
      const again = await agent.callTool({ name: "browser_navigate", arguments: { url: page("after") } });
      expect(again.isError ?? false, textOf(again)).toBe(false);
      expect(await titleOf(agent)).toBe("after");
      const now = backgroundStatus(ID, { env })?.pid;
      expect(now).toBeGreaterThan(0);
      expect(now).not.toBe(gone);
    }, 120_000);
  },
);
