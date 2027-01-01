import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server as HttpServer, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  CreateMessageRequestSchema,
  CreateMessageResultSchema,
  ElicitRequestSchema,
  ElicitationCompleteNotificationSchema,
  ListToolsRequestSchema,
  ResourceUpdatedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Manifest, parseManifest } from "../src/core/manifest.js";
import { DescriptionCache } from "../src/mcpd/cache.js";
import { DefaultConnector, RotatingLog } from "../src/mcpd/connectors.js";
import { Gateway, decodeCwdHeaders } from "../src/mcpd/gateway.js";
import { InstanceManager } from "../src/mcpd/instances.js";
import { profileToken } from "../src/mcpd/tokens.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fixture-server.mjs", import.meta.url));
const TOKEN = "test-token";
/** Sessions authenticate with a profile token; "default" unless a test names one. */
const sessionAuth = (headers: Record<string, string> = {}) =>
  `Bearer ${profileToken(TOKEN, headers["X-Turno-Profile"] ?? "default")}`;

let sb: Sandbox;
let gw: Gateway;
let manager: InstanceManager;
let port: number;
let manifest: Manifest;
let clients: Client[] = [];
let children: ChildProcess[] = [];
let remotes: { close(): Promise<void> }[] = [];
let spawnLog: string;
let eventsLog: string;
let toolsFile: string;
let startDelayFile: string;
/**
 * Milliseconds the manager's clock runs ahead of the real one. Idle limits and leases are
 * tested by moving it forward (`advance`) instead of sleeping past them.
 */
let skew = 0;
const advance = (ms: number) => {
  skew += ms;
};

function fixtureToml(name: string, extra = "", account = "keychain:default-account"): string {
  const env = `{ FIXTURE_LOG = ${JSON.stringify(spawnLog)}, FIXTURE_EVENTS = ${JSON.stringify(eventsLog)}, FIXTURE_TOOLS_FILE = ${JSON.stringify(toolsFile)}, FIXTURE_START_DELAY_FILE = ${JSON.stringify(startDelayFile)}, FIXTURE_ACCOUNT = ${JSON.stringify(account)} }`;
  return `[server.${name}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(FIXTURE)}]\nenv = ${env}\n${extra}\n`;
}

interface BootOpts {
  port?: number;
  /** Use the real lookup of a client process folder; other tests get none, to stay deterministic. */
  realProcessCwd?: boolean;
  breakerBaseMs?: number;
}

async function boot(toml: string, o: BootOpts = {}): Promise<void> {
  manifest = parseManifest(toml);
  skew = 0;
  manager = new InstanceManager({
    now: () => Date.now() + skew,
    cache: new DescriptionCache(join(sb.home, "cache")),
    connector: new DefaultConnector({
      resolve: async (v) =>
        v === "keychain:default-account"
          ? "personal"
          : v === "keychain:work-account"
            ? "work"
            : v === "keychain:rem-token"
              ? "Bearer remote-secret"
              : v,
      serversDir: join(sb.home, "servers"),
      logsDir: join(sb.home, "logs"),
      baseEnv: { PATH: process.env.PATH ?? "" },
    }),
    home: sb.home,
    ...(o.breakerBaseMs ? { breakerBaseMs: o.breakerBaseMs } : {}),
  });
  gw = new Gateway({
    manager,
    manifest: () => manifest,
    token: TOKEN,
    clientRequestTimeoutMs: 5000,
    ...(o.realProcessCwd ? {} : { processCwd: async () => undefined }),
  });
  port = await gw.listen(o.port ?? 0);
}

interface ConnectOpts {
  headers?: Record<string, string>;
  elicit?: () => unknown;
  /** The elicitation capability to declare with `elicit` (form only by default). */
  elicitModes?: Record<string, unknown>;
  sample?: () => unknown;
}

async function connectWith(server: string, o: ConnectOpts = {}): Promise<Client> {
  const caps: Record<string, unknown> = {};
  if (o.elicit) caps.elicitation = o.elicitModes ?? { form: {} };
  if (o.sample) caps.sampling = {};
  const client = new Client({ name: "test", version: "1" }, { capabilities: caps });
  if (o.elicit) {
    const answer = o.elicit;
    client.setRequestHandler(ElicitRequestSchema, async () => answer() as never);
  }
  if (o.sample) {
    const answer = o.sample;
    client.setRequestHandler(CreateMessageRequestSchema, async () => answer() as never);
  }
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${server}`), {
    requestInit: { headers: { Authorization: sessionAuth(o.headers), ...(o.headers ?? {}) } },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

const connect = (server: string, headers: Record<string, string> = {}, onElicit?: () => unknown) =>
  connectWith(server, { headers, ...(onElicit ? { elicit: onElicit } : {}) });

async function callText(c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return r.content[0]?.text ?? "";
}

function lines(file: string): string[] {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const spawns = () => lines(spawnLog).length;
const events = () => lines(eventsLog);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64 = (path: string) => Buffer.from(path, "utf8").toString("base64url");

async function waitFor(cond: () => boolean, what = "condition", ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

const inflight = () => manager.list().reduce((n, i) => n + i.upstream.inflight, 0);

/** Start the fixture's `hang` tool and resolve, with the call's result to come, once the server is running it. */
async function hanging(c: Client, ms: number): Promise<{ result: Promise<string> }> {
  const started = () => events().filter((e) => e.startsWith("hang ")).length;
  const before = started();
  const done = callText(c, "hang", { ms });
  await waitFor(() => started() > before, "the hang call to start");
  return { result: done };
}

/** A sampling answer that records which session gave it. */
const modelOf = (asked: string[], who: string) => () => (
  asked.push(who), { model: who, role: "assistant", content: { type: "text", text: "ok" } }
);

beforeEach(() => {
  sb = sandbox();
  spawnLog = join(sb.home, "spawns.log");
  eventsLog = join(sb.home, "events.log");
  toolsFile = join(sb.home, "tools.txt");
  startDelayFile = join(sb.home, "start-delay.txt");
  clients = [];
  children = [];
  remotes = [];
});

afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const ch of children) ch.kill("SIGKILL");
  await manager?.stopAll();
  await gw?.close();
  for (const r of remotes) await r.close();
  sb.cleanup();
});

describe("mcpd gateway", () => {
  it("answers lists from the cache and starts the server only on a real call", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    expect(spawns()).toBe(1); // cold cache: one start to learn the tools
    expect(a.getInstructions()).toBe("fixture instructions");
    await manager.stopAll();

    const b = await connect("fx");
    const tools = await b.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("counter");
    expect(spawns()).toBe(1); // warm cache: nothing started
    expect(await callText(b, "echo", { text: "hi" })).toBe("hi");
    expect(spawns()).toBe(2);
  });

  it("shares one process across sessions in shared scope", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    const b = await connect("fx");
    expect(await callText(a, "counter")).toBe("1");
    expect(await callText(b, "counter")).toBe("2");
  });

  it("isolates by Claude session PID in session scope and reuses on reconnect", async () => {
    await boot(fixtureToml("fx", 'scope = "session"'));
    const a = await connect("fx", { "X-Turno-Pid": String(process.pid) });
    const a2 = await connect("fx", { "X-Turno-Pid": String(process.pid) });
    const other = spawn("sleep", ["30"]);
    children.push(other);
    const b = await connect("fx", { "X-Turno-Pid": String(other.pid) });
    expect(await callText(a, "counter")).toBe("1");
    expect(await callText(a2, "counter")).toBe("2");
    expect(await callText(b, "counter")).toBe("1");

    other.kill();
    await new Promise((r) => other.once("exit", r));
    const stopped = await manager.reap();
    expect(stopped.some((s) => s.includes("owner exited"))).toBe(true);
    expect(manager.list()).toHaveLength(1);
  });

  it("runs a profile variant with its own credentials", async () => {
    await boot(fixtureToml("fx", '[server.fx.variant.work]\nenv = { FIXTURE_ACCOUNT = "keychain:work-account" }'));
    const personal = await connect("fx", { "X-Turno-Profile": "personal" });
    const work = await connect("fx", { "X-Turno-Profile": "work" });
    expect(JSON.parse(await callText(personal, "whoami")).account).toBe("personal");
    expect(JSON.parse(await callText(work, "whoami")).account).toBe("work");
    expect(
      manager
        .list()
        .map((i) => i.variant)
        .sort(),
    ).toEqual(["default", "work"]);
  });

  it("starts project servers in the session's project root (legacy plain header)", async () => {
    await boot(fixtureToml("fx", 'scope = "project"'));
    const dir = join(sb.home, "proj", "sub");
    mkdirSync(dir, { recursive: true });
    const a = await connect("fx", { "X-Turno-Cwd": dir });
    expect(realpathSync(JSON.parse(await callText(a, "whoami")).cwd)).toBe(realpathSync(dir));
  });

  it("stops idle instances", async () => {
    await boot(fixtureToml("fx", 'idle = "0.2s"'));
    const a = await connect("fx");
    await callText(a, "echo", { text: "x" });
    advance(400);
    await manager.reap();
    expect(manager.list()).toHaveLength(0);
    expect(await callText(a, "counter")).toBe("1"); // restarts transparently
  });

  it("grants exclusive servers to one session at a time", async () => {
    await boot(fixtureToml("fx", 'exclusive = true\nlease = "0.3s"'));
    const a = await connect("fx", { "X-Turno-Pid": String(process.pid), "X-Turno-Profile": "personal" });
    const b = await connect("fx");
    expect(await callText(a, "counter")).toBe("1");
    await expect(b.callTool({ name: "counter", arguments: {} })).rejects.toThrow(/in use by another session/);
    // A refused session does not join the instance, so it gets none of its messages.
    expect(manager.list()[0]?.clients.size).toBe(1);
    advance(450);
    expect(await callText(b, "counter")).toBe("2");
  });

  it("hands an exclusive lease over, and the new holder's server requests reach it", async () => {
    await boot(fixtureToml("fx", 'exclusive = true\nlease = "0.3s"'));
    const asked: string[] = [];
    const a = await connectWith("fx", { headers: { "X-Turno-Pid": String(process.pid) }, sample: modelOf(asked, "A") });
    const b = await connectWith("fx", { sample: modelOf(asked, "B") });
    expect(await callText(a, "counter")).toBe("1");
    advance(450);
    expect(JSON.parse(await callText(b, "sampleFor", {})).model).toBe("B");
    // The old holder left the instance with the lease.
    expect(manager.list()[0]?.clients.size).toBe(1);
    expect(asked).toEqual(["B"]);
  });

  it("tells a server that tracks sessions when an exclusive lease passes on, as when the session closes", async () => {
    const toml = fixtureToml("fx", 'exclusive = true\nlease = "0.3s"').replace(
      'FIXTURE_ACCOUNT = "keychain:default-account"',
      'FIXTURE_ACCOUNT = "keychain:default-account", FIXTURE_SESSIONS = "1"',
    );
    await boot(toml);
    const ended = () => events().filter((e) => e.startsWith("session_ended"));
    const a = await connect("fx", { "X-Turno-Pid": String(process.pid) });
    const b = await connect("fx");
    expect(await callText(a, "counter")).toBe("1");
    advance(450);
    expect(await callText(b, "counter")).toBe("2");
    await (a.transport as StreamableHTTPClientTransport).terminateSession();
    await waitFor(() => ended().length > 0, "session_ended for the old holder");
    await sleep(200);
    expect(ended()).toHaveLength(1);
  });

  it("relays elicitation to the calling session and progress back to it", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx", {}, () => ({ action: "accept", content: { name: "Ada" } }));
    expect(JSON.parse(await callText(a, "ask"))).toEqual({ action: "accept", content: { name: "Ada" } });
    const seen: number[] = [];
    await a.callTool({ name: "slow", arguments: { steps: 3 } }, undefined, {
      onprogress: (p) => seen.push(p.progress),
    });
    expect(seen).toEqual([1, 2, 3]);
  });

  it("rejects requests without the token or from a browser origin", async () => {
    await boot(fixtureToml("fx"));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const noToken = await fetch(`http://127.0.0.1:${port}/mcp/fx`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });
    expect(noToken.status).toBe(401);
    const origin = await fetch(`http://127.0.0.1:${port}/mcp/fx`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" },
    });
    expect(origin.status).toBe(403);
    const unknown = await fetch(`http://127.0.0.1:${port}/mcp/nope`, {
      method: "POST",
      body,
      headers: { authorization: sessionAuth() },
    });
    expect(unknown.status).toBe(404);
  });
});

describe("call lifecycle", () => {
  it("settles a cancelled call, so the instance can idle out", async () => {
    await boot(fixtureToml("fx", 'idle = "0.2s"'));
    const a = await connect("fx");
    const ac = new AbortController();
    const call = a.callTool({ name: "hang", arguments: { ms: 10_000 } }, undefined, { signal: ac.signal });
    await waitFor(() => inflight() === 1, "the call in flight");
    ac.abort();
    await expect(call).rejects.toThrow();
    await waitFor(() => inflight() === 0, "the cancelled call to settle");
    await waitFor(() => events().some((e) => e.startsWith("cancelled")), "the server to see the cancellation");
    advance(300);
    expect(await manager.reap()).toEqual(["fx: idle"]);
  });

  it("drops a call cancelled while its server is still starting", async () => {
    await boot(fixtureToml("fx"));
    await connect("fx"); // learns the tools
    await manager.stopAll();
    writeFileSync(startDelayFile, "1500");
    const b = await connect("fx"); // warm cache: nothing starts yet
    const ac = new AbortController();
    const call = b.callTool({ name: "hang", arguments: { ms: 10_000 } }, undefined, { signal: ac.signal });
    await waitFor(() => spawns() === 2, "the server process");
    ac.abort();
    await expect(call).rejects.toThrow();
    // Stdio keeps order: had the hang been sent upstream, the server would log it before this echo.
    expect(await callText(b, "echo", { text: "up" })).toBe("up");
    expect(events().filter((e) => e.startsWith("hang"))).toEqual([]);
    // The fresh start relists in the background; no session has a call in flight.
    expect(manager.list().map((i) => i.upstream.inflightByClient())).toEqual([{}]);
  });

  it("drops a resource subscribe cancelled while its server is still starting", async () => {
    await boot(fixtureToml("fx"));
    await connect("fx"); // learns the tools
    await manager.stopAll();
    writeFileSync(startDelayFile, "3000");
    const b = await connect("fx"); // warm cache: nothing starts yet
    const ac = new AbortController();
    const sub = b.subscribeResource({ uri: "test://cancelled" }, { signal: ac.signal });
    await waitFor(() => spawns() === 2, "the server process");
    ac.abort();
    await expect(sub).rejects.toThrow();
    // Stdio keeps order: had the subscribe been sent upstream, the server would log it before this echo.
    expect(await callText(b, "echo", { text: "up" })).toBe("up");
    expect(events().filter((e) => e.startsWith("subscribe"))).toEqual([]);
    expect(manager.list()[0]?.subscriptions.size).toBe(0);
  });

  it("drops the request of a session that ends while its server is still starting", async () => {
    await boot(fixtureToml("fx", "exclusive = true"));
    await connect("fx"); // learns the tools
    await manager.stopAll();
    writeFileSync(startDelayFile, "1500");
    const a = await connect("fx"); // warm cache: nothing starts yet
    void a.callTool({ name: "hang", arguments: { ms: 10_000 } }).catch(() => {});
    await waitFor(() => spawns() === 2, "the server process");
    await (a.transport as StreamableHTTPClientTransport).terminateSession();
    const b = await connect("fx");
    expect(await callText(b, "echo", { text: "up" })).toBe("up");
    expect(events().filter((e) => e.startsWith("hang"))).toEqual([]);
  });

  it("cancels and settles the calls of a session that goes away", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    const call = a.callTool({ name: "hang", arguments: { ms: 10_000 } }).catch((err: Error) => err);
    await waitFor(() => inflight() === 1, "the call in flight");
    await (a.transport as StreamableHTTPClientTransport).terminateSession();
    await waitFor(() => inflight() === 0, "the orphaned call to settle");
    await waitFor(() => events().some((e) => e.startsWith("cancelled")), "the server to see the cancellation");
    await a.close();
    await call;
  });

  it("cancels a call that runs past call_timeout", async () => {
    await boot(fixtureToml("fx", 'call_timeout = "0.3s"'));
    const a = await connect("fx");
    const started = Date.now();
    await expect(a.callTool({ name: "hang", arguments: { ms: 10_000 } })).rejects.toThrow(/timed out after 0.3s/);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(inflight()).toBe(0);
    await waitFor(() => events().some((e) => e.startsWith("cancelled")), "the server to see the cancellation");
  });

  it("applies a manifest reload to open sessions and retires the old instance", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    expect(JSON.parse(await callText(a, "whoami")).account).toBe("personal");

    manifest = parseManifest(fixtureToml("fx", "", "keychain:work-account"));
    expect(JSON.parse(await callText(a, "whoami")).account).toBe("work"); // same session, new definition
    const b = await connect("fx");
    expect(JSON.parse(await callText(b, "whoami")).account).toBe("work");
    expect(await manager.reap()).toEqual(["fx: definition changed"]);
    expect(manager.list()).toHaveLength(1);

    // Settings outside the launch line count too: a new idle limit means a new instance.
    manifest = parseManifest(fixtureToml("fx", 'idle = "45m"', "keychain:work-account"));
    await callText(a, "counter");
    expect(
      manager
        .list()
        .map((i) => i.server.idle)
        .sort(),
    ).toEqual([1800, 2700]);

    manifest = parseManifest("");
    await expect(a.callTool({ name: "counter", arguments: {} })).rejects.toThrow(/no longer served by mcpd/);
  });

  it("keeps an exclusive lease while its holder has a call in flight", async () => {
    await boot(fixtureToml("fx", 'exclusive = true\nlease = "0.3s"'));
    const a = await connect("fx", { "X-Turno-Pid": String(process.pid) });
    const b = await connect("fx");
    const long = callText(a, "hang", { ms: 1200 });
    await waitFor(() => inflight() === 1, "the long call");
    advance(450);
    await expect(b.callTool({ name: "counter", arguments: {} })).rejects.toThrow(/in use by another session/);
    expect(await long).toBe("woke");
  });

  it("keeps a session server past its idle limit while the session's process lives", async () => {
    await boot(fixtureToml("fx", 'scope = "session"\nidle = "0.2s"'));
    const a = await connect("fx", { "X-Turno-Pid": String(process.pid) });
    await callText(a, "echo", { text: "x" });
    advance(400);
    expect(await manager.reap()).toEqual([]);
    expect(manager.list()).toHaveLength(1);
  });

  it("accepts request bodies larger than the SDK's 4 MiB default", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    const big = "x".repeat(6 * 1024 * 1024);
    expect((await callText(a, "echo", { text: big })).length).toBe(big.length);
  });

  it("opens a circuit breaker after repeated start failures and shows the server log", async () => {
    await boot(
      `[server.bad]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ["-e", "console.error('boom from bad'); process.exit(1)"]\n`,
      {
        breakerBaseMs: 60_000,
      },
    );
    for (let i = 0; i < 3; i++)
      await expect(connect("bad")).rejects.toThrow(/could not start|initialize failed|exited/);
    await waitFor(
      () => lines(join(sb.home, "logs", "bad.log")).some((l) => l.includes("boom from bad")),
      "the server log",
    );
    const started = Date.now();
    const err = (await connect("bad").catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/failed to start 3 times in a row/);
    expect(err.message).toContain("boom from bad");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("recreates a session it does not know (mcpd restarted) instead of answering 404", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    expect(await callText(a, "counter")).toBe("1");
    const samePort = port;
    await manager.stopAll();
    await gw.close();
    await boot(fixtureToml("fx"), { port: samePort });
    // The first try may land on a keep-alive socket of the old server; a 404 would fail every try.
    let echoed = "";
    for (let i = 0; i < 20 && echoed !== "back"; i++)
      echoed = await callText(a, "echo", { text: "back" }).catch(() => "");
    expect(echoed).toBe("back");
    expect(gw.sessionCount()).toBe(1);
  });
});

describe("server-to-client routing", () => {
  it("refuses an elicitation it cannot tie to one session instead of guessing", async () => {
    await boot(fixtureToml("fx"));
    const asked: string[] = [];
    const a = await connect("fx", {}, () => (asked.push("A"), { action: "accept", content: { n: "A" } }));
    const b = await connect("fx", {}, () => (asked.push("B"), { action: "accept", content: { n: "B" } }));
    const fromA = callText(a, "askLater", { ms: 300 });
    const fromB = callText(b, "hang", { ms: 1000 });
    expect(JSON.parse(await fromA).error).toMatch(/cannot tell which one/);
    expect(asked).toEqual([]);
    expect(await fromB).toBe("woke");
  });

  it("sends a request tied to one session's call to that session only, also once the call has ended", async () => {
    await boot(fixtureToml("fx"));
    const asked: string[] = [];
    const a = await connectWith("fx", { sample: modelOf(asked, "A") });
    const b = await connectWith("fx", { sample: modelOf(asked, "B") });
    const { result: busyB } = await hanging(b, 1000);
    expect(JSON.parse(await callText(a, "sampleFor", { related: true })).model).toBe("A");
    // The request names A's call, which has ended: it must not go to B, the one call in flight then.
    expect(await callText(a, "sampleFor", { related: true, after: 0 })).toBe("scheduled");
    await waitFor(() => events().some((e) => e.startsWith("late-sample")), "the late request's answer");
    expect(events().find((e) => e.startsWith("late-sample"))).toMatch(/late-sample error .*not in flight/);
    expect(await busyB).toBe("woke");
    expect(asked).toEqual(["A"]);
  });

  it("sends a request that names no call to the one call in flight, whichever session made it", async () => {
    await boot(fixtureToml("fx"));
    const asked: string[] = [];
    const a = await connectWith("fx", { sample: modelOf(asked, "A") });
    const b = await connectWith("fx", { sample: modelOf(asked, "B") });
    const { result: busyB } = await hanging(b, 1000);
    expect(await callText(a, "sampleFor", { after: 0 })).toBe("scheduled");
    await waitFor(() => events().some((e) => e.startsWith("late-sample")), "the late request's answer");
    expect(events().find((e) => e.startsWith("late-sample"))).toBe("late-sample B");
    expect(await busyB).toBe("woke");
    expect(asked).toEqual(["B"]);
  });

  it("refuses a request it cannot tie to one of two calls in flight", async () => {
    await boot(fixtureToml("fx"));
    const asked: string[] = [];
    const a = await connectWith("fx", { sample: modelOf(asked, "A") });
    const { result: other } = await hanging(a, 1000);
    expect(JSON.parse(await callText(a, "sampleFor", { related: true })).model).toBe("A");
    const refusal = JSON.parse(await callText(a, "sampleFor", {})).error;
    expect(refusal).toMatch(/cannot tell which one.*scope = "session"/);
    expect(refusal).not.toMatch(/relatedRequestId/);
    expect(await other).toBe("woke");
    expect(asked).toEqual(["A"]);
  });

  it("refuses a request that comes when no call is in flight", async () => {
    await boot(fixtureToml("fx"));
    const asked: string[] = [];
    const a = await connectWith("fx", { sample: modelOf(asked, "A") });
    expect(await callText(a, "sampleFor", { after: 0 })).toBe("scheduled");
    await waitFor(() => events().some((e) => e.startsWith("late-sample")), "the late request's answer");
    expect(events().find((e) => e.startsWith("late-sample"))).toMatch(/late-sample error .*no call/);
    expect(asked).toEqual([]);
  });

  it("delivers an elicitation's completion only to the session that answered it", async () => {
    await boot(fixtureToml("fx"));
    const got: { a: string[]; b: string[] } = { a: [], b: [] };
    const opts = { elicit: () => ({ action: "accept" }), elicitModes: { form: {}, url: {} } };
    const a = await connectWith("fx", opts);
    const b = await connectWith("fx", opts);
    a.setNotificationHandler(
      ElicitationCompleteNotificationSchema,
      async (n) => void got.a.push(n.params.elicitationId),
    );
    b.setNotificationHandler(
      ElicitationCompleteNotificationSchema,
      async (n) => void got.b.push(n.params.elicitationId),
    );
    // B's call is the one in flight when the completion of A's elicitation comes.
    const { result: busyB } = await hanging(b, 1000);
    expect(JSON.parse(await callText(a, "askUrl", { id: "e1", completeAfter: 0, related: true }))).toEqual({
      action: "accept",
    });
    await waitFor(() => got.a.includes("e1"), "the completion on A");
    expect(await busyB).toBe("woke");
    // An id no session started goes nowhere; a notification sent during a call arrives before its result.
    expect(await callText(a, "complete", { id: "unknown" })).toBe("sent");
    expect(got).toEqual({ a: ["e1"], b: [] });
    // An id that A's elicitation still holds is not given to B.
    expect(JSON.parse(await callText(a, "askUrl", { id: "e2", completeAfter: 60_000 }))).toEqual({ action: "accept" });
    await expect(b.callTool({ name: "askUrl", arguments: { id: "e2", completeAfter: 60_000 } })).rejects.toThrow(
      /elicitation id e2, which is in use/,
    );
  });

  it("relays a remote server's request on the response stream of its call to that call's session", async () => {
    const r = await remote("http");
    await boot(`[server.rem]\nurl = ${JSON.stringify(r.url)}\nheaders = { Authorization = "keychain:rem-token" }\n`);
    const asked: string[] = [];
    const a = await connectWith("rem", { sample: modelOf(asked, "A") });
    const b = await connectWith("rem", { sample: modelOf(asked, "B") });
    const busyB = callText(b, "hold", { ms: 1000 });
    await waitFor(() => r.holding > 0, "B's call to start");
    // Two calls are in flight: only the stream the request came on ties it to A's call.
    expect(await callText(a, "sampleIn")).toBe("A");
    expect(await busyB).toBe("held");
    expect(asked).toEqual(["A"]);
  });

  it("offers elicitation upstream only when the client supports it", async () => {
    await boot(fixtureToml("fx"));
    const plain = await connect("fx");
    await expect(plain.callTool({ name: "ask", arguments: {} })).rejects.toThrow(/does not support form elicitation/);
  });

  it("passes sampling through to the calling session", async () => {
    await boot(fixtureToml("fx"));
    const a = await connectWith("fx", {
      sample: () => ({ model: "test-model", role: "assistant", content: { type: "text", text: "pong" } }),
    });
    expect(JSON.parse(await callText(a, "sample"))).toEqual({ model: "test-model", text: "pong" });
  });

  it("answers roots/list from the project folder, also right after the server starts", async () => {
    await boot(fixtureToml("fx", 'scope = "project"'));
    const dir = join(sb.home, "proj");
    mkdirSync(dir, { recursive: true });
    const a = await connect("fx", { "X-Turno-Cwd-B64": b64(dir) });
    const expected = [{ uri: pathToFileURL(realpathSync(dir)).href, name: "proj" }];
    expect(JSON.parse(await callText(a, "roots")).roots).toEqual(expected);
    await waitFor(() => events().some((e) => e.startsWith("init-roots")), "the startup roots");
    expect(events().find((e) => e.startsWith("init-roots"))).toBe(`init-roots ${JSON.stringify(expected)}`);
  });

  it("does not offer roots to a shared server", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx", { "X-Turno-Cwd-B64": b64(sb.home) });
    expect(JSON.parse(await callText(a, "roots")).error).toMatch(/turno did not offer roots to fx/);
  });

  it("sends resource updates only to the sessions that subscribed", async () => {
    await boot(fixtureToml("fx"));
    const got: { a: string[]; b: string[] } = { a: [], b: [] };
    const a = await connect("fx");
    const b = await connect("fx");
    a.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => void got.a.push(n.params.uri));
    b.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => void got.b.push(n.params.uri));
    await a.subscribeResource({ uri: "test://one" });
    await b.subscribeResource({ uri: "test://two" });
    await callText(b, "touch", { uri: "test://one" });
    await waitFor(() => got.a.length === 1, "the subscriber's update");
    // Updates reach b in order: once the update of its own URI is in, one for test://one would be too.
    await callText(b, "touch", { uri: "test://two" });
    await waitFor(() => got.b.includes("test://two"), "b's own update");
    expect(got.b).toEqual(["test://two"]);
    await b.subscribeResource({ uri: "test://one" });
    await a.unsubscribeResource({ uri: "test://one" });
    // One upstream subscription per URI, dropped only when its last subscriber leaves.
    expect(events().filter((e) => e === "subscribe test://one")).toHaveLength(1);
    expect(events().filter((e) => e === "unsubscribe test://one")).toHaveLength(0);
    await b.unsubscribeResource({ uri: "test://one" });
    expect(events().filter((e) => e === "unsubscribe test://one")).toHaveLength(1);
  });
});

describe("session folder", () => {
  it("decodes a base64url folder with characters outside Latin-1", async () => {
    await boot(fixtureToml("fx", 'scope = "project"'));
    const dir = join(sb.home, "日本 Café 🚀");
    mkdirSync(dir, { recursive: true });
    const a = await connect("fx", { "X-Turno-Cwd-B64": b64(dir) });
    expect(realpathSync(JSON.parse(await callText(a, "whoami")).cwd)).toBe(realpathSync(dir));
  });

  it("repairs a legacy header that carried raw UTF-8 bytes", () => {
    const path = "/Users/a/Café/日本";
    expect(decodeCwdHeaders({ "x-turno-cwd": Buffer.from(path, "utf8").toString("latin1") })).toBe(path);
    expect(decodeCwdHeaders({ "x-turno-cwd-b64": b64(path), "x-turno-cwd": "/elsewhere" })).toBe(path);
    expect(decodeCwdHeaders({ "x-turno-cwd-b64": "${TURNO_SESSION_CWD_B64}" })).toBeUndefined();
    expect(decodeCwdHeaders({ "x-turno-cwd": "relative/path" })).toBeUndefined();
  });

  it("falls back to the folder of the client process", async () => {
    await boot(fixtureToml("fx", 'scope = "project"'), { realProcessCwd: true });
    const dir = join(sb.home, "from-pid");
    mkdirSync(dir, { recursive: true });
    const child = spawn("sleep", ["30"], { cwd: dir });
    children.push(child);
    const a = await connect("fx", { "X-Turno-Pid": String(child.pid) });
    expect(realpathSync(JSON.parse(await callText(a, "whoami")).cwd)).toBe(realpathSync(dir));
  });

  it("says which folder is missing instead of failing the spawn", async () => {
    await boot(fixtureToml("fx", `cwd = ${JSON.stringify(join(sb.home, "gone"))}`));
    await expect(connect("fx")).rejects.toThrow(/gone \(cwd in mcp.toml\) does not exist/);
  });
});

describe("descriptions", () => {
  it("relists after a real start and tells clients when the tools changed", async () => {
    await boot(fixtureToml("fx"));
    const a = await connect("fx");
    await manager.stopAll();
    writeFileSync(toolsFile, "extra_tool\n");
    let changed = 0;
    a.setNotificationHandler(ToolListChangedNotificationSchema, async () => void changed++);
    expect((await a.listTools()).tools.map((t) => t.name)).not.toContain("extra_tool"); // still the cache
    await callText(a, "echo", { text: "start it" });
    await waitFor(() => changed === 1, "tools/list_changed");
    expect((await a.listTools()).tools.map((t) => t.name)).toContain("extra_tool");
  });

  it("tells open sessions when an mcp.toml change filters their tools, and only those", async () => {
    await boot(fixtureToml("fx") + fixtureToml("other"));
    const a = await connect("fx");
    const b = await connect("other");
    let changedA = 0;
    let changedB = 0;
    a.setNotificationHandler(ToolListChangedNotificationSchema, async () => void changedA++);
    b.setNotificationHandler(ToolListChangedNotificationSchema, async () => void changedB++);
    // The SDK client opens its notification stream after initialize; a call makes sure it is up.
    await callText(a, "echo", { text: "x" });
    await callText(b, "echo", { text: "x" });
    const tell = gw.beforeViewChange();
    manifest = parseManifest(fixtureToml("fx", 'tools = { deny = ["counter"] }') + fixtureToml("other"));
    expect(tell()).toBe(1);
    await waitFor(() => changedA === 1, "tools/list_changed for fx");
    expect((await a.listTools()).tools.map((t) => t.name)).not.toContain("counter");
    expect(changedB).toBe(0);
    // Nothing changed for anyone: nobody is told.
    expect(gw.beforeViewChange()()).toBe(0);
  });

  it("forwards resources/list to the instance of each project", async () => {
    await boot(fixtureToml("fx", 'scope = "project"'));
    const one = join(sb.home, "one");
    const two = join(sb.home, "two");
    mkdirSync(one);
    mkdirSync(two);
    const a = await connect("fx", { "X-Turno-Cwd-B64": b64(one) });
    const b = await connect("fx", { "X-Turno-Cwd-B64": b64(two) });
    expect((await a.listResources()).resources.map((r) => r.uri)).toEqual([pathToFileURL(realpathSync(one)).href]);
    expect((await b.listResources()).resources.map((r) => r.uri)).toEqual([pathToFileURL(realpathSync(two)).href]);
  });

  it("refreshes through POST /refresh/<server> without a restart", async () => {
    await boot(fixtureToml("fx"));
    // The daemon and its clients share this process. Stalled past the server's keep-alive window,
    // a request can go out on a kept socket the server closes in the same turn: ECONNRESET.
    // Each request here opens its own connection.
    const post = (path: string, auth = true) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { connection: "close", ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}) },
      });
    const a = await connect("fx", { connection: "close" });
    await manager.stopAll();
    expect(await (await post("/refresh/fx")).json()).toEqual({
      server: "fx",
      refreshed: [],
      forgotten: ["fx@default"],
      errors: {},
    });
    expect(existsSync(join(sb.home, "cache", "fx@default.json"))).toBe(false);

    await callText(a, "counter"); // running again
    writeFileSync(toolsFile, "late_tool\n");
    await manager.stopAll();
    await callText(a, "counter");
    expect(await (await post("/refresh/fx")).json()).toMatchObject({ refreshed: ["fx@default"], forgotten: [] });
    expect(await (await post("/refresh")).json()).toMatchObject({ servers: { fx: { refreshed: ["fx@default"] } } });
    expect((await post("/refresh/fx", false)).status).toBe(401);
    expect((await post("/refresh/nope")).status).toBe(404);
  });
});

/** A remote MCP server that can forget its sessions, over Streamable HTTP or legacy SSE. */
async function remote(
  kind: "http" | "sse",
): Promise<{ url: string; forget(): void; auth: string[]; holding: number; close(): Promise<void> }> {
  const auth: string[] = [];
  const make = () => {
    const s = new Server({ name: "remote", version: "1" }, { capabilities: { tools: {} } });
    const tool = (name: string) => ({ name, inputSchema: { type: "object" as const, properties: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [tool("ping2"), tool("hold"), tool("sampleIn")],
    }));
    s.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
      if (req.params.name === "hold") {
        handle.holding++;
        await new Promise((res) => setTimeout(res, Number(req.params.arguments?.ms ?? 500)));
        return text("held");
      }
      if (req.params.name === "sampleIn") {
        // The SDK sends a request made through `extra` on the response stream of this call.
        const r = await extra.sendRequest(
          {
            method: "sampling/createMessage",
            params: { messages: [{ role: "user", content: { type: "text", text: "hi" } }], maxTokens: 10 },
          },
          CreateMessageResultSchema,
        );
        return text(r.model);
      }
      return text("pong");
    });
    return s;
  };
  const http = new Map<string, StreamableHTTPServerTransport>();
  const sse = new Map<string, SSEServerTransport>();
  const server: HttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    auth.push(String(req.headers.authorization ?? ""));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (kind === "sse") {
      if (req.method === "GET" && url.pathname === "/sse") {
        const t = new SSEServerTransport("/messages", res);
        sse.set(t.sessionId, t);
        await make().connect(t);
        return;
      }
      const t = sse.get(url.searchParams.get("sessionId") ?? "");
      if (!t) return void res.writeHead(404).end();
      await t.handlePostMessage(req, res);
      return;
    }
    const sid = req.headers["mcp-session-id"] as string | undefined;
    if (sid) {
      const t = http.get(sid);
      if (!t) return void res.writeHead(404).end("Session not found");
      await t.handleRequest(req, res);
      return;
    }
    const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => void http.set(id, t),
    });
    await make().connect(t);
    await t.handleRequest(req, res);
  });
  const p = await new Promise<number>((r) =>
    server.listen(0, "127.0.0.1", () => r((server.address() as { port: number }).port)),
  );
  const handle = {
    url: `http://127.0.0.1:${p}/${kind === "sse" ? "sse" : "mcp"}`,
    auth,
    holding: 0,
    forget: () => http.clear(),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  remotes.push(handle);
  return handle;
}

describe("remote proxies", () => {
  it("reconnects once when the remote server forgot the session", async () => {
    const r = await remote("http");
    await boot(`[server.rem]\nurl = ${JSON.stringify(r.url)}\nheaders = { Authorization = "keychain:rem-token" }\n`);
    const a = await connect("rem");
    expect(await callText(a, "ping2")).toBe("pong");
    r.forget();
    expect(await callText(a, "ping2")).toBe("pong");
    expect(r.auth.every((h) => h === "Bearer remote-secret")).toBe(true);
  });

  it('speaks legacy SSE when the entry says type = "sse"', async () => {
    const r = await remote("sse");
    await boot(
      `[server.rem]\nurl = ${JSON.stringify(r.url)}\ntype = "sse"\nheaders = { Authorization = "keychain:rem-token" }\n`,
    );
    const a = await connect("rem");
    expect(await callText(a, "ping2")).toBe("pong");
    expect(r.auth.every((h) => h === "Bearer remote-secret")).toBe(true);
  });
});

describe("server logs", () => {
  it("rotates by size while the server runs", () => {
    const file = join(sb.home, "logs", "x.log");
    const log = new RotatingLog(file, 10);
    log.write("12345678\n");
    log.write("abcdefgh\n");
    log.end();
    expect(readFileSync(`${file}.1`, "utf8")).toBe("12345678\n");
    expect(readFileSync(file, "utf8")).toBe("abcdefgh\n");
  });
});
