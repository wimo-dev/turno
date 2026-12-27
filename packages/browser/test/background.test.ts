import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import {
  containsPath,
  scopeWorkspaceFile,
  sessionWorkspace,
  workspaceOf,
  workspaceRoot,
} from "../src/session-workspace.js";
import { liveFilePath } from "../src/live.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BACKGROUND_IDLE_MS } from "../src/background-protocol.js";
import { type BackgroundServer, extractBackground, serveBackground } from "../src/background.js";
import {
  backgroundDir,
  backgroundLogPath,
  backgroundOptionsPath,
  backgroundSocketPath,
  backgroundStatePath,
  backgroundTokenPath,
  liveBackground,
  readBackgroundState,
  isPipePath,
} from "../src/background-state.js";
import {
  BackgroundError,
  backgroundStatus,
  openBackgroundSession,
  startBackground,
  stopBackground,
  stopBackgroundWhenIdle,
} from "../src/client.js";
import type { Engine, LaunchRequest } from "../src/engine.js";
import { createHost, serve } from "../src/host.js";
import { runtimeLockPath, stopCommand } from "../src/runtime-lock.js";
import type { SharingMode } from "../src/sharing.js";
import { type TurnoTool, turnoZod } from "../src/tools.js";
import { type UpstreamContext, upstream } from "../src/upstream.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ProcTable } from "turno-core/process";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { alive, waitFor } from "./helpers/chrome.js";
import { type Sandbox, sandbox, expectMode } from "./helpers/sandbox.js";

/**
 * The background server of an identity (`--background`) and its client: in process with a fake
 * engine (sessions, the lease, the transports, the idle limit), and as the built program started
 * by the client (start, stop, a stale state file, the rule with stdio servers). Nothing here
 * starts Chrome; background-chrome.test.ts does.
 *
 * The state folder is a short one under /tmp, so the Unix socket path fits the system's limit
 * (the sandbox HOME under the macOS temp folder is too long for one).
 */

const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const ID = "work";

let sb: Sandbox;
let stateRoot: string;
let env: NodeJS.ProcessEnv;
const servers: BackgroundServer[] = [];
const children: ChildProcess[] = [];

beforeEach(() => {
  sb = sandbox();
  stateRoot = realpathSync(mkdtempSync(process.platform === "win32" ? join(tmpdir(), "tb-") : "/tmp/tb-"));
  env = { ...sb.env, TURNO_STATE_DIR: stateRoot };
});

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close("test end");
  await stopBackground(ID, { env }).catch(() => {});
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
  rmSync(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  sb.cleanup();
});

function textOf(res: unknown): string {
  return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

/** A test tool that reports the client session the host gave the call. */
function sessionTool(wait?: () => Promise<void>): TurnoTool {
  const z = turnoZod();
  return {
    schema: {
      name: "turno_test_session",
      title: "Session (test)",
      description: "Reports the session.",
      inputSchema: z.object({}),
      type: "readOnly",
    },
    browser: false,
    async handle(ctx) {
      await wait?.();
      return { content: [{ type: "text", text: `session: ${ctx.session ?? "none"}` }] };
    },
  };
}

function failingEngine(): Engine & { launches: LaunchRequest[] } {
  const launches: LaunchRequest[] = [];
  return {
    id: "chrome",
    launches,
    async launch(request) {
      launches.push(request);
      throw new Error("no browser in this test");
    },
  };
}

async function host(tools: TurnoTool[], engine: Engine = failingEngine()) {
  const config = await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: join(sb.home, "profile") },
    {},
  );
  return createHost({ config, cliOptions: {}, turnoTools: tools, engine, identity: { id: ID, env } });
}

async function startInProcess(
  options: {
    tools?: TurnoTool[];
    sharing?: SharingMode;
    transport?: "socket" | "tcp";
    idleMs?: number;
    sweepMs?: number;
    leaseMs?: number;
    holding?: () => boolean;
  } = {},
): Promise<BackgroundServer & { reasons: string[] }> {
  const reasons: string[] = [];
  const served = Object.assign(await host(options.tools ?? [sessionTool()]), { holding: options.holding });
  await served.live?.start();
  const server = await serveBackground(served, {
    identity: { id: ID, env },
    idleMs: options.idleMs ?? 0,
    sharing: () => options.sharing ?? "session",
    transport: options.transport ?? "socket",
    signals: false,
    onClosed: (reason) => reasons.push(reason),
    log: () => {},
    ...(options.sweepMs !== undefined ? { sweepMs: options.sweepMs } : {}),
    ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
  });
  servers.push(server);
  return Object.assign(server, { reasons });
}

/** A process that lives until the test kills it, with `--background` on its command line. */
function bystander(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", "--background"], {
    stdio: "ignore",
  });
  children.push(child);
  return child;
}

describe("--background flags", () => {
  it("takes --background and --background-idle out, with the env as the fallback", () => {
    expect(extractBackground(["--identity", "w", "--headless"], {})).toEqual({
      background: false,
      idleMs: DEFAULT_BACKGROUND_IDLE_MS,
      idleSet: false,
      rest: ["--identity", "w", "--headless"],
    });
    expect(extractBackground(["--background", "--background-idle", "30m", "--identity", "w"], {})).toMatchObject({
      background: true,
      idleMs: 30 * 60_000,
      idleSet: true,
      rest: ["--identity", "w"],
    });
    expect(extractBackground(["--background"], { TURNO_BROWSER_BACKGROUND_IDLE: "0" })).toMatchObject({
      idleMs: 0,
      idleSet: true,
    });
    expect(
      extractBackground(["--background", "--background-idle=90s"], { TURNO_BROWSER_BACKGROUND_IDLE: "1h" }).idleMs,
    ).toBe(90_000);
  });

  it("refuses a bad duration, --background-idle alone, and --port or --host with --background", () => {
    expect(() => extractBackground(["--background", "--background-idle", "soon"], {})).toThrow(
      /--background-idle must be a duration/,
    );
    expect(() => extractBackground(["--background"], { TURNO_BROWSER_BACKGROUND_IDLE: "x" })).toThrow(
      /TURNO_BROWSER_BACKGROUND_IDLE must be a duration/,
    );
    expect(() => extractBackground(["--background-idle", "5m"], {})).toThrow(/applies only with --background/);
    expect(() => extractBackground(["--background", "--port", "8931"], {})).toThrow(/drop --port/);
    expect(() => extractBackground(["--background", "--host=127.0.0.1"], {})).toThrow(/drop --host/);
  });
});

describe("the background server in process", () => {
  it("removes the exit listener on close", async () => {
    const before = process.listenerCount("exit");
    const file = liveFilePath(ID, env);
    for (let i = 0; i < 3; i++) {
      const server = await startInProcess();
      expect(existsSync(file)).toBe(true);
      await server.close("test end");
    }
    expect(process.listenerCount("exit")).toBe(before);
    expect(existsSync(file)).toBe(false);
  });

  it("is ready on a Unix socket in a private folder, and serves a tool call", async () => {
    const server = await startInProcess();
    expect(server.state).toMatchObject({ v: 1, pid: process.pid, identity: ID, transport: "socket" });
    expect(server.state.socket).toBe(backgroundSocketPath(ID, env));
    expect(readBackgroundState(ID, env)).toEqual(server.state);
    expectMode(backgroundDir(ID, env), 0o700);
    expectMode(backgroundStatePath(ID, env), 0o600);
    expectMode(backgroundSocketPath(ID, env), 0o600);
    expect(existsSync(backgroundTokenPath(ID, env))).toBe(false);

    const s = await openBackgroundSession(ID, { env, start: false });
    expect(s.resumed).toBe(false);
    expect(textOf(await s.callTool("turno_test_session"))).toMatch(/^session: [0-9a-f-]{36}$/);
    await s.end();
  });

  it("continues a session from a second connection: same client session, so the same tabs", async () => {
    await startInProcess();
    const first = await openBackgroundSession(ID, { env, start: false });
    const key = textOf(await first.callTool("turno_test_session"));
    await first.close();

    const again = await openBackgroundSession(ID, {
      env,
      start: false,
      session: { id: first.id, protocolVersion: first.protocolVersion! },
    });
    expect(again.resumed).toBe(true);
    expect(again.id).toBe(first.id);
    expect(textOf(await again.callTool("turno_test_session"))).toBe(key);

    const other = await openBackgroundSession(ID, { env, start: false });
    expect(other.id).not.toBe(first.id);
    await again.end();
    // Ended: the next try to continue it opens a new session.
    const after = await openBackgroundSession(ID, {
      env,
      start: false,
      session: { id: first.id, protocolVersion: first.protocolVersion! },
    });
    expect(after.resumed).toBe(false);
    expect(textOf(await after.callTool("turno_test_session"))).not.toBe(key);
    await after.end();
    await other.end();
  });

  it("puts its own client session in _meta, whatever the client sent there", async () => {
    await startInProcess();
    const s = await openBackgroundSession(ID, { env, start: false });
    const key = textOf(await s.callTool("turno_test_session"));
    const res = await s.callTool("turno_test_session", { _meta: { "io.turno/session": "forged" } });
    expect(textOf(res)).toBe(key);
    await s.end();
  });

  it('with "sharing": "session", refuses a second session while the first holds the browser', async () => {
    await startInProcess({ sharing: "session" });
    const a = await openBackgroundSession(ID, { env, start: false, owner: process.pid });
    const b = await openBackgroundSession(ID, { env, start: false });
    expect((await a.callTool("turno_test_session")).isError ?? false).toBe(false);
    const refused = await b.callTool("turno_test_session");
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(
      new RegExp(
        `^### Error\nbrowser identity "${ID}" is in use by another session of its background server \\(owner pid ${process.pid}\\) since \\d`,
      ),
    );
    expect(textOf(refused)).toContain('"sharing": "tabs"');
    await a.end();
    expect((await b.callTool("turno_test_session")).isError ?? false).toBe(false);
    await b.end();
  });

  it('with "sharing": "session", lets the lease go after leaseMs without a call', async () => {
    await startInProcess({ sharing: "session", leaseMs: 200 });
    const a = await openBackgroundSession(ID, { env, start: false });
    const b = await openBackgroundSession(ID, { env, start: false });
    await a.callTool("turno_test_session");
    expect((await b.callTool("turno_test_session")).isError).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect((await b.callTool("turno_test_session")).isError ?? false).toBe(false);
    await a.end();
    await b.end();
  });

  it('with "sharing": "tabs", serves several sessions at once, each with its own client session', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    await startInProcess({
      sharing: "tabs",
      tools: [
        sessionTool(async () => {
          if (first) {
            first = false;
            await held;
          }
        }),
      ],
    });
    const a = await openBackgroundSession(ID, { env, start: false });
    const b = await openBackgroundSession(ID, { env, start: false });
    const slow = a.callTool("turno_test_session");
    const quick = await b.callTool("turno_test_session");
    expect(quick.isError ?? false).toBe(false);
    release();
    expect(textOf(await slow)).not.toBe(textOf(quick));
    await a.end();
    await b.end();
  });

  it("ends a session whose owner process exited, and its lease with it", async () => {
    await startInProcess({ sharing: "session", sweepMs: 50 });
    const owner = bystander();
    const a = await openBackgroundSession(ID, { env, start: false, owner: owner.pid! });
    const b = await openBackgroundSession(ID, { env, start: false });
    await a.callTool("turno_test_session");
    expect((await b.callTool("turno_test_session")).isError).toBe(true);
    owner.kill("SIGKILL");
    expect(await waitFor(() => !alive(owner.pid!), 5000)).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect((await b.callTool("turno_test_session")).isError ?? false).toBe(false);
    await b.end();
    await a.close();
  });

  it("compares folder names according to the platform", () => {
    expect(containsPath("/private", "/PRIVATE/settings", "darwin")).toBe(true);
    expect(containsPath("/private", "/PRIVATE/settings", "linux")).toBe(false);
    expect(containsPath("C:/Private", "c:/PRIVATE/settings", "win32")).toBe(true);
    expect(containsPath("/proj", "/proj2", "darwin")).toBe(false);
  });

  it("leaves a file upstream names in its own output folder to upstream, and refuses other files outside the session's folder", async () => {
    const work = join(sb.home, "work");
    mkdirSync(work, { recursive: true });
    const options = { config: {}, cwd: sb.home };
    // Where a video stopped without a name is saved.
    const video = join(upstream().tools.outputDir(options as never), "video.webm");
    const seen: string[] = [];
    const context = {
      options,
      workspaceFile: async (file: string) => {
        seen.push(file);
        return file;
      },
    } as unknown as UpstreamContext;
    scopeWorkspaceFile(context);
    await sessionWorkspace.run({ cwd: work }, async () => {
      expect(await context.workspaceFile(video)).toBe(video);
      await expect(context.workspaceFile(join(sb.home, "other.txt"))).rejects.toThrow("outside the workspace");
    });
    await sessionWorkspace.run({ reason: "the session has no workspace" }, async () => {
      expect(await context.workspaceFile(video)).toBe(video);
      await expect(context.workspaceFile("in.txt")).rejects.toThrow("Cannot use file arguments");
    });
    expect(seen).toEqual([video, video]);
  });

  it("writes into the server's folder only outside a background session, never for a refused one", () => {
    expect(workspaceRoot("/server")).toBe("/server");
    expect(sessionWorkspace.run({ cwd: "/work" }, () => workspaceRoot("/server"))).toBe("/work");
    expect(() =>
      sessionWorkspace.run({ reason: "the session has no workspace" }, () => workspaceRoot("/server")),
    ).toThrow("Cannot use file arguments because the session has no workspace");
  });

  it("refuses ancestors of home and both sides of a turno root through a link", () => {
    expect(workspaceOf(dirname(sb.home), env).reason).toContain("cd ~/Downloads");
    const project = join(sb.home, "proj");
    const child = join(project, "private", "settings");
    mkdirSync(child, { recursive: true });
    const alias = join(sb.home, "alias");
    symlinkSync(project, alias, "junction");
    env.TURNO_CONFIG_DIR = join(alias, "private");
    env.TURNO_DATA_DIR = join(sb.home, "proj2", "pending");
    for (const folder of [project, dirname(child), child])
      expect(workspaceOf(folder, env).reason).toContain("turno's own folders");
    mkdirSync(join(sb.home, "proj2"));
    expect(workspaceOf(join(sb.home, "proj2"), env).reason).toContain("turno's own folders");
  });

  it("checks every file against the original workspace before starting a browser", async () => {
    const root = join(sb.home, "Downloads");
    mkdirSync(root);
    const neighbor = sb.write("Downloads2/file", "outside");
    const other = sb.write("other/file", "outside");
    await startInProcess({ sharing: "tabs" });
    const open = (workspace?: string) => openBackgroundSession(ID, { env, start: false, workspace });
    for (const workspace of [
      undefined,
      "relative",
      other,
      join(root, "missing"),
      parse(root).root,
      stateRoot,
      sb.home,
    ]) {
      const s = await open(workspace);
      expect(textOf(await s.callTool("turno_test_session"))).toContain("session:");
      const result = await s.callTool("browser_snapshot", { filename: "out", _meta: { cwd: root } });
      expect(textOf(result)).toContain(workspace === sb.home ? "cd ~/Downloads" : "workspace");
      await s.end();
    }
    const first = await open(root);
    await first.close();
    const s = await openBackgroundSession(ID, { env, start: false, workspace: sb.home, session: { id: first.id } });
    expect(s.resumed).toBe(true);
    symlinkSync(dirname(other), join(root, "link"), "junction");
    // Upstream's output folder too: only a path upstream made itself (a video with no name) skips the
    // workspace check, never one the agent names, which could be another session's recording.
    const output = join(upstream().tools.outputDir({ config: {}, cwd: process.cwd() } as never), "video.webm");
    for (const path of [other, neighbor, "../other/file", "link/file", output]) {
      const result = await s.callTool("browser_file_upload", { paths: ["ok", path], _meta: { cwd: dirname(other) } });
      expect(textOf(result)).toContain("outside the workspace");
    }
    expect(textOf(await s.callTool("browser_snapshot", { filename: output }))).toContain("outside the workspace");
    expect(textOf(await s.callTool("browser_network_requests", { filename: "requests.txt" }))).toContain(
      "no browser in this test",
    );
    expect(textOf(await s.callTool("browser_snapshot", { filename: "out", _meta: { cwd: stateRoot } }))).toContain(
      "no browser in this test",
    );
    await s.end();
  });

  it("on loopback, asks for the token in a 0600 file and checks the Host header", async () => {
    const server = await startInProcess({ transport: "tcp" });
    expect(server.state).toMatchObject({ transport: "tcp", tokenFile: backgroundTokenPath(ID, env) });
    expectMode(backgroundTokenPath(ID, env), 0o600);
    const token = readFileSync(backgroundTokenPath(ID, env), "utf8").trim();
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(JSON.stringify(readBackgroundState(ID, env))).not.toContain(token);

    const url = `http://127.0.0.1:${server.state.port}/mcp`;
    const cwd = join(sb.home, "project");
    mkdirSync(cwd);
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: { experimental: { "io.turno/workspace": { cwd } } },
        clientInfo: { name: "t", version: "0" },
      },
    };
    const post = (headers: Record<string, string>) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(init),
      });
    const denied = await post({});
    expect(denied.status).toBe(401);
    expect(denied.headers.has("mcp-session-id")).toBe(false);
    expect((await post({ authorization: "Bearer wrong" })).status).toBe(401);

    const s = await openBackgroundSession(ID, { env, start: false });
    expect((await s.callTool("turno_test_session")).isError ?? false).toBe(false);
    await s.end();
  });

  it("exits after the idle limit without a request, and removes its files", async () => {
    const server = await startInProcess({ idleMs: 300, sweepMs: 50 });
    const s = await openBackgroundSession(ID, { env, start: false });
    await s.callTool("turno_test_session");
    await s.close();
    await server.closed;
    expect(server.reasons).toEqual(["no request for 0s"]);
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
    expect(existsSync(backgroundSocketPath(ID, env))).toBe(false);
    expect(backgroundStatus(ID, { env })).toBeUndefined();
  });

  it("does not exit while the pace holds a request, between calls too", async () => {
    let holding = true;
    const server = await startInProcess({ idleMs: 200, sweepMs: 50, holding: () => holding });
    await new Promise((r) => setTimeout(r, 600));
    expect(server.reasons).toEqual([]);
    holding = false;
    await server.closed;
    expect(server.reasons).toEqual(["no request for 0s"]);
  });

  it("does not exit while a call runs past the idle limit", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const server = await startInProcess({ idleMs: 200, sweepMs: 50, tools: [sessionTool(() => held)] });
    const s = await openBackgroundSession(ID, { env, start: false });
    const call = s.callTool("turno_test_session");
    await new Promise((r) => setTimeout(r, 600));
    expect(server.reasons).toEqual([]);
    release();
    expect((await call).isError ?? false).toBe(false);
    await s.close();
    await server.closed;
  });

  it("stops once no request is in flight when asked to stop when idle", async () => {
    let entered!: () => void;
    const running = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const tool = sessionTool(() => {
      entered();
      return held;
    });
    const server = await startInProcess({ tools: [tool] });
    expect(readBackgroundState(ID, env)?.stopWhenIdle).toBe(true);
    const s = await openBackgroundSession(ID, { env, start: false });
    const call = s.callTool("turno_test_session");
    await running;
    let stopped = false;
    const stopping = stopBackgroundWhenIdle(ID, { env }).then((r) => {
      stopped = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect([stopped, server.reasons]).toEqual([false, []]);
    release();
    expect((await call).isError ?? false).toBe(false);
    expect(await stopping).toBe(true);
    expect(server.reasons).toEqual(["stop requested by its client once no request was in flight"]);
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
  });

  it("refuses to wait for a server that would stop at once, and leaves it running", async () => {
    const server = await startInProcess();
    const file = backgroundStatePath(ID, env);
    const { stopWhenIdle: _, ...older } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(older));
    await expect(stopBackgroundWhenIdle(ID, { env })).rejects.toThrow("cannot wait for its requests to end");
    expect(server.reasons).toEqual([]);
  });

  it("refuses to start while another background server of the identity runs", async () => {
    const other = bystander();
    mkdirSync(backgroundDir(ID, env), { recursive: true });
    const state = {
      v: 1,
      pid: other.pid,
      identity: ID,
      version: "0.0.0",
      startedAt: new Date().toISOString(),
      idleMs: 0,
    };
    writeFileSync(backgroundStatePath(ID, env), JSON.stringify(state));
    await expect(startInProcess()).rejects.toThrow(
      new RegExp(`the background server of browser identity "${ID}" already runs \\(pid ${other.pid}`),
    );
    expect(readBackgroundState(ID, env)?.pid).toBe(other.pid);
  });

  it("refuses to start while another process has the identity's Chrome open (runtime lock)", async () => {
    const other = bystander();
    mkdirSync(join(stateRoot, "browser", "identities", ID), { recursive: true });
    writeFileSync(
      runtimeLockPath(ID, env),
      JSON.stringify({ nodePid: other.pid, holder: "mcp", startedAt: new Date().toISOString() }),
    );
    await expect(startInProcess()).rejects.toThrow(
      /is in use by turno-browser-mcp .* The background server owns the identity's browser while it runs, so it starts only when no other process has it open\./,
    );
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
  });

  it("takes over the state file and socket a killed server left", async () => {
    const gone = bystander();
    gone.kill("SIGKILL");
    await waitFor(() => !alive(gone.pid!), 5000);
    mkdirSync(backgroundDir(ID, env), { recursive: true });
    writeFileSync(
      backgroundStatePath(ID, env),
      JSON.stringify({
        v: 1,
        pid: gone.pid,
        identity: ID,
        version: "0.0.0",
        startedAt: new Date().toISOString(),
        idleMs: 0,
        transport: "socket",
        socket: backgroundSocketPath(ID, env),
      }),
    );
    // A socket file stays behind a killed server; Windows removes a pipe with its process.
    const staleSocket = () => process.platform !== "win32" && writeFileSync(backgroundSocketPath(ID, env), "");
    staleSocket();
    expect(backgroundStatus(ID, { env })).toBeUndefined();
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
    staleSocket();
    const server = await startInProcess();
    expect(server.state.pid).toBe(process.pid);
    const s = await openBackgroundSession(ID, { env, start: false });
    expect((await s.callTool("turno_test_session")).isError ?? false).toBe(false);
    await s.end();
  });
});

describe("the background server as a program, through the client", () => {
  it("starts detached, is found by a second start, serves a tool call, and stops", async () => {
    const first = await startBackground(ID, { env, bin, args: ["--headless"] });
    expect(first.started).toBe(true);
    expect(first.state).toMatchObject({ identity: ID, transport: "socket" });
    expect(first.state.pid).not.toBe(process.pid);
    expect(alive(first.state.pid)).toBe(true);
    expectMode(backgroundLogPath(ID, env), 0o600);

    const second = await startBackground(ID, { env, bin });
    expect(second).toEqual({ state: first.state, started: false });

    const s = await openBackgroundSession(ID, { env, start: false });
    const res = await s.callTool("browser_flows", {});
    expect(textOf(res)).toContain(`Identity "${ID}" has no saved flows yet`);
    await s.end();

    expect(await stopBackground(ID, { env })).toBe(true);
    expect(alive(first.state.pid)).toBe(false);
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
    expect(existsSync(backgroundSocketPath(ID, env))).toBe(false);
    expect(await stopBackground(ID, { env })).toBe(false);
  });

  // On Windows, stopBackground stops a server with this request (there is no SIGTERM): an answer
  // lost to the server's own closing reads as no answer, and the client then kills it, Chrome open.
  it("answers a request to stop before it closes the request's connection", async () => {
    const server = await startInProcess();
    const socketPath = readBackgroundState(ID, env)!.socket!;
    const answer = await new Promise<number | string>((resolve) => {
      const req = httpRequest({ socketPath, path: "/shutdown", method: "POST" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
      req.end();
    });
    expect(answer).toBe(202);
    await waitFor(() => server.reasons.length > 0, 5_000);
    expect(server.reasons).toEqual(["stop requested by its client"]);
  });

  it("restarts with the idle limit it had through background restart --when-idle", async () => {
    const first = await startBackground(ID, { env, bin, args: ["--headless", "--background-idle", "7m"] });
    const cli = join(dirname(bin), "..", "cli", "main.js");
    expect(first.state.headless).toBe(true);
    const r = spawnSync(process.execPath, [cli, "background", "restart", ID, "--when-idle"], {
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`restarted the background server of "${ID}": pid ${first.state.pid}`);
    const now = backgroundStatus(ID, { env });
    expect(now?.pid).not.toBe(first.state.pid);
    expect(now?.idleMs).toBe(7 * 60_000);
    expect(now?.headless).toBe(true);
    // This process started it, so it is reaped once spawnSync gives the event loop back.
    expect(await waitFor(() => !alive(first.state.pid), 5_000)).toBe(true);
  });

  it("opens a session and starts the server on the way when it is not running", async () => {
    const s = await openBackgroundSession(ID, { env, owner: process.pid, start: { bin, args: ["--headless"] } });
    expect(alive(s.state.pid)).toBe(true);
    expect((await s.listTools()).map((t) => t.name)).toContain("browser_navigate");
    await s.close();
  });

  it("makes a stdio server of the identity refuse calls that need the browser, without launching one", async () => {
    const { state } = await startBackground(ID, { env, bin, args: ["--headless"] });
    const engine = failingEngine();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await serve(await host([sessionTool()], engine), serverSide);
    const client = new Client({ name: "stdio-agent", version: "0.0.0" });
    await client.connect(clientSide);
    const res = await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(
      `browser identity "${ID}" is served by its background server (pid ${state.pid}) since ${state.startedAt}, which owns the identity's browser while it runs. Stop it with \`turno-browser background stop ${ID}\` (or \`${stopCommand(state.pid)}\`; ${process.platform === "win32" ? "that ends its Chrome with it" : "it closes its Chrome first"}), or wait: it exits after 15m without a request; then try again.`,
    );
    expect(engine.launches).toEqual([]);
    // A tool that needs no browser still answers.
    expect((await client.callTool({ name: "turno_test_session", arguments: {} })).isError ?? false).toBe(false);
    await client.close();
  });

  it("does not start while another process holds the identity's runtime lock, and says why", async () => {
    mkdirSync(join(stateRoot, "browser", "identities", ID), { recursive: true });
    writeFileSync(
      runtimeLockPath(ID, env),
      JSON.stringify({ nodePid: process.pid, holder: "mcp", startedAt: new Date().toISOString() }),
    );
    const start = startBackground(ID, { env, bin, args: ["--headless"] });
    await expect(start).rejects.toThrow(BackgroundError);
    await expect(start).rejects.toThrow(
      new RegExp(`browser identity "${ID}" is in use by turno-browser-mcp \\(pid ${process.pid}\\)`),
    );
    expect(backgroundStatus(ID, { env })).toBeUndefined();
  });

  it("exits after --background-idle without a request", async () => {
    const { state } = await startBackground(ID, { env, bin, args: ["--headless", "--background-idle", "1s"] });
    expect(state.idleMs).toBe(1000);
    expect(await waitFor(() => !alive(state.pid), 10_000)).toBe(true);
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
    expect(readFileSync(backgroundLogPath(ID, env), "utf8")).toContain(
      `background server of "${ID}" stops: no request for 1s`,
    );
  });

  it("treats the state of a killed server as stale, and starts a new one", async () => {
    const { state } = await startBackground(ID, { env, bin, args: ["--headless"] });
    process.kill(state.pid, "SIGKILL");
    expect(await waitFor(() => !alive(state.pid), 5000)).toBe(true);
    expect(existsSync(backgroundStatePath(ID, env))).toBe(true);
    expect(backgroundStatus(ID, { env })).toBeUndefined();
    expect(existsSync(backgroundStatePath(ID, env))).toBe(false);

    const next = await startBackground(ID, { env, bin, args: ["--headless"] });
    expect(next.started).toBe(true);
    expect(next.state.pid).not.toBe(state.pid);
    const s = await openBackgroundSession(ID, { env, start: false });
    expect((await s.callTool("browser_flows", {})).isError ?? false).toBe(false);
    await s.end();
  });

  describe.skipIf(process.platform === "win32")("with a process table read a moment ago", () => {
    /** A state file that names `pid`, as a server of that pid would have left it. */
    function writeStateOf(pid: number): void {
      mkdirSync(backgroundDir(ID, env), { recursive: true, mode: 0o700 });
      writeFileSync(
        backgroundStatePath(ID, env),
        JSON.stringify({
          v: 1,
          pid,
          identity: ID,
          version: "0.0.0",
          startedAt: new Date().toISOString(),
          idleMs: 0,
          transport: "socket",
          socket: backgroundSocketPath(ID, env),
        }),
      );
    }
    /** What `ps` showed a moment ago: `pid` ran this command. */
    const reading = (pid: number, command: string): ProcTable => new Map([[pid, { pid, ppid: 1, pgid: pid, command }]]);

    it("recovers when the server it showed is gone: the second try reads the table anew", async () => {
      // The pid of a server that exited and went to another program, which is what the old reading missed.
      const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      children.push(other);
      writeStateOf(other.pid!);
      const old = reading(other.pid!, "node turno-browser-mcp --identity work --background");
      const s = await openBackgroundSession(ID, {
        env,
        procTable: () => old,
        start: { bin, args: ["--headless"] },
      });
      expect(s.state.pid).not.toBe(other.pid);
      expect(alive(s.state.pid)).toBe(true);
      await s.close();
    });

    it("never removes the files of a server that runs, on the word of that reading", () => {
      const server = bystander();
      writeStateOf(server.pid!);
      const old = reading(server.pid!, "node unrelated.js");
      expect(liveBackground(ID, env, () => old)?.pid).toBe(server.pid);
      expect(existsSync(backgroundStatePath(ID, env))).toBe(true);
    });

    it("answers a status from the reading it is given, as do's client asks for it", () => {
      // A program that is no server: only the reading given calls it one.
      const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      children.push(other);
      writeStateOf(other.pid!);
      let reads = 0;
      const given = () => {
        reads++;
        return reading(other.pid!, "node turno-browser-mcp --identity work --background");
      };
      expect(backgroundStatus(ID, { env, procTable: given })?.pid).toBe(other.pid);
      expect(reads).toBe(1);
      // Read anew, the table shows no server there, and the state goes.
      expect(backgroundStatus(ID, { env })).toBeUndefined();
      expect(existsSync(backgroundStatePath(ID, env))).toBe(false);
    });
  });

  it("refuses --background without --identity", async () => {
    const child = spawn(process.execPath, [bin, "--background"], { env, stdio: ["ignore", "ignore", "pipe"] });
    children.push(child);
    let err = "";
    child.stderr!.on("data", (d: Buffer) => {
      err += d.toString();
    });
    const code = await new Promise<number | null>((r) => child.once("exit", r));
    expect(code).toBe(2);
    expect(err).toContain("--background needs --identity <id>");
  });
});

describe("where the background server listens on Windows", () => {
  it("is a named pipe per identity and state folder, never a file", () => {
    const env = { USERPROFILE: "C:\\Users\\a", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" };
    const pipe = backgroundSocketPath("work", env, "win32");
    expect(pipe).toMatch(/^\\\\\.\\pipe\\turno-browser-work-[0-9a-f]{16}$/);
    expect(isPipePath(pipe)).toBe(true);
    expect(backgroundSocketPath("work", env, "win32")).toBe(pipe);
    expect(backgroundSocketPath("work", { ...env, TURNO_STATE_DIR: "D:\\turno" }, "win32")).not.toBe(pipe);
    expect(backgroundSocketPath("home", env, "win32")).not.toBe(pipe.replace("-work-", "-home-"));
    expect(isPipePath(backgroundSocketPath("work", { HOME: "/home/a" }, "linux"))).toBe(false);
  });
});

describe("the options a background server ran with", () => {
  it("are recorded where its config turned the value off, and kept after it stops", async () => {
    const served = await host([sessionTool()]);
    served.config.browser.launchOptions.chromiumSandbox = false;
    const server = await serveBackground(served, {
      identity: { id: ID, env },
      idleMs: 0,
      sharing: () => "session",
      transport: "socket",
      signals: false,
      onClosed: () => {},
      log: () => {},
    });
    servers.push(server);
    expect(readFileSync(backgroundOptionsPath(ID, env), "utf8")).toBe('{"chromiumSandbox":false}\n');
    await server.close("test");
    expect(existsSync(backgroundOptionsPath(ID, env))).toBe(true);
    await startInProcess();
    expect(existsSync(backgroundOptionsPath(ID, env))).toBe(false);
  });
});
