import { Agent, type IncomingMessage, type Server, type ServerResponse, createServer, get } from "node:http";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpdRequest } from "../src/cli/commands/mcp.js";
import { gatewayHeaders } from "../src/cli/commands/mcp-headers.js";
import { launcherText } from "../src/cli/launchers.js";
import { main } from "../src/cli/main.js";
import { parseManifest } from "../src/core/manifest.js";
import { DescriptionCache } from "../src/mcpd/cache.js";
import { DefaultConnector } from "../src/mcpd/connectors.js";
import { PortBusyError, type RunningDaemon, startDaemon } from "../src/mcpd/daemon.js";
import { Gateway, type GatewayOptions } from "../src/mcpd/gateway.js";
import { connectMcpd, helloProof, verifiedFetch } from "../src/mcpd/hello.js";
import { PeerCheck, type PeerSocket } from "../src/mcpd/peer-check.js";
import { InstanceManager } from "../src/mcpd/instances.js";
import { profileToken } from "../src/mcpd/tokens.js";
import { fakeCommand, fakeIo } from "./helpers/cli.js";
import { freePort, withHello } from "./helpers/net.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const TOKEN = "f".repeat(64);
let sb: Sandbox;
let servers: Server[] = [];
let daemons: RunningDaemon[] = [];
let gateways: { gw: Gateway; manager: InstanceManager }[] = [];

beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  for (const d of daemons) await d.stop().catch(() => {});
  for (const g of gateways) {
    await g.gw.close();
    await g.manager.stopAll();
  }
  for (const s of servers) s.close();
  daemons = [];
  gateways = [];
  servers = [];
  sb.cleanup();
});

/**
 * A process of this user on mcpd's port that is not mcpd. It records which paths it was asked
 * for and whether a request carried any Authorization header (never the value). With
 * `proofFrom` it answers the hello with a proof made from that token.
 */
async function foreignHolder(status: number, proofFrom?: string, at = 0): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seen.push(`${req.method} ${url.pathname} ${req.headers.authorization === undefined ? "no-auth" : "AUTH"}`);
    const proof = proofFrom
      ? helloProof(proofFrom, url.searchParams.get("nonce") ?? "", req.socket.localPort ?? 0)
      : undefined;
    // With a length, as mcpd answers: the hello refuses a chunked answer before it looks at the proof.
    const body = JSON.stringify({ pid: process.pid, proof });
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(at, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  sb.write(".config/turno/config.toml", `[mcpd]\nport = ${port}\n`);
  sb.write(
    ".config/turno/mcp.toml",
    '[server.calc]\ncommand = "calc-mcp"\n\n[server.browser-client]\ncommand = "b"\nargs = ["--identity", "client"]\n',
    0o600,
  );
  sb.write(".local/state/turno/mcpd.token", `${TOKEN}\n`, 0o600);
  return { port, seen };
}

describe("a port held by something that is not mcpd", () => {
  it.each([200, 401])("gets no credential from any command that talks to mcpd (it answers %i)", async (status) => {
    const { seen } = await foreignHolder(status);
    await expect(startDaemon({ env: sb.env })).rejects.toBeInstanceOf(PortBusyError);
    await main(["doctor"], fakeIo(sb.env));
    await main(["doctor", "--security"], fakeIo(sb.env));
    await main(["status"], fakeIo(sb.env));
    await main(["mcp", "refresh", "calc"], fakeIo(sb.env));
    for (const argv of [
      ["mcp", "call", "calc", "add", "--arg", "a=1"],
      ["browser", "do", "client", "snapshot"],
    ]) {
      const io = fakeIo(sb.env);
      expect(await main(argv, io)).toBe(5);
      expect(io.errors.join("\n")).toMatch(/does not answer as mcpd|not your mcpd/);
    }
    await main(["mcp", "top"], fakeIo(sb.env));
    // `turno mcp logout` tells mcpd through this request.
    expect(await mcpdRequest(sb.env, "POST", "/logout/calc", 2000, () => {})).toBe("down");
    const st = fakeIo(sb.env);
    expect(await main(["mcp", "daemon", "status"], st)).not.toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["GET /hello no-auth"]));
  });

  it("trusts only a holder that proves it holds the token", async () => {
    const { port, seen } = await foreignHolder(200, "e".repeat(64));
    const wrong = await connectMcpd(port, TOKEN, { env: sb.env });
    expect(wrong.state).toBe("foreign");
    expect(seen).toEqual(["GET /hello no-auth"]);

    const d = await startDaemon({ env: sb.env, port: 0 });
    daemons.push(d);
    const right = await connectMcpd(d.port, TOKEN, { env: sb.env });
    expect(right.state).toBe("ours");
    if (right.state === "ours") {
      expect(right.link.pid).toBe(process.pid);
      expect((await right.link.request("GET", "/status")).status).toBe(200);
      right.link.close();
    }
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "calls a holder outdated only when it runs turno's own mcpd command line",
    async () => {
      const server =
        'require("node:http").createServer((q, r) => r.writeHead(401).end()).listen(0, "127.0.0.1", function () { console.log(this.address().port) });';
      const children: ChildProcess[] = [];
      const holder = async (name: string) => {
        sb.write(`bin/${name}`, server);
        const child = spawn(process.execPath, [join(sb.home, "bin", name), "mcp", "daemon", "run"], {
          stdio: ["ignore", "pipe", "ignore"],
        });
        children.push(child);
        const line = await new Promise<string>((r) => child.stdout?.once("data", (d: Buffer) => r(String(d))));
        return Number(line.trim());
      };
      try {
        expect((await connectMcpd(await holder("turno"), TOKEN, { env: sb.env })).state).toBe("outdated");
        expect((await connectMcpd(await holder("other.js"), TOKEN, { env: sb.env })).state).toBe("foreign");
      } finally {
        for (const c of children) c.kill();
      }
    },
  );

  it.skipIf(process.getuid === undefined)("does not even send the hello to another user's process", async () => {
    const { port, seen } = await foreignHolder(200, TOKEN);
    const v = await connectMcpd(port, TOKEN, { env: sb.env, uid: (process.getuid?.() ?? 0) + 1 });
    expect(v).toMatchObject({ state: "foreign", otherUser: true });
    expect(seen).toEqual([]);
  });
});

async function gateway(opts: Partial<GatewayOptions> = {}, port = 0): Promise<number> {
  const manager = new InstanceManager({
    cache: new DescriptionCache(join(sb.home, "cache")),
    connector: new DefaultConnector({
      resolve: async (v) => v,
      serversDir: join(sb.home, "s"),
      logsDir: join(sb.home, "l"),
      baseEnv: {},
    }),
    home: sb.home,
  });
  const fixture = new URL("./fixtures/fixture-server.mjs", import.meta.url).pathname;
  const manifest = parseManifest(
    `[server.fx]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(fixture)}]\n`,
  );
  const gw = new Gateway({
    manager,
    manifest: () => manifest,
    token: TOKEN,
    processCwd: async () => undefined,
    ...opts,
  });
  gateways.push({ gw, manager });
  return gw.listen(port);
}

describe("mcpd", () => {
  it("refuses connections from another user, the hello included", async () => {
    const other = await gateway({ peerAllowed: async () => false });
    const hello = `/hello?nonce=${"a".repeat(64)}`;
    expect((await fetch(`http://127.0.0.1:${other}${hello}`)).status).toBe(403);
    const own = await gateway({ peerAllowed: async () => true });
    expect((await fetch(`http://127.0.0.1:${own}${hello}`)).status).toBe(200);
  });

  it("closes a refused connection, so the client's next one is checked afresh", async () => {
    const verdicts = [false, true];
    let asked = 0;
    const port = await gateway({ peerAllowed: async () => verdicts[asked++] ?? true });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const hello = () =>
      new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
        get({ host: "127.0.0.1", port, path: `/hello?nonce=${"a".repeat(64)}`, agent }, (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection }));
        }).on("error", reject);
      });
    expect(await hello()).toEqual({ status: 403, connection: "close" });
    expect((await hello()).status).toBe(200);
    expect(asked).toBe(2);
    agent.destroy();
  });

  it("lets only the profile that created a session rebuild it after a restart", async () => {
    const post = (port: number, profile: string, body: unknown, sid?: string) =>
      fetch(`http://127.0.0.1:${port}/mcp/fx`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${profileToken(TOKEN, profile)}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" } : {}),
        },
        body: JSON.stringify(body),
      });
    const port = await gateway();
    const init = await post(port, "work", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent", version: "1" } },
    });
    const sid = init.headers.get("mcp-session-id")!;
    await init.text();
    const first = gateways.pop()!;
    await first.gw.close();
    await first.manager.stopAll();

    await gateway({}, port);
    const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
    const other = await post(port, "personal", ping, sid);
    expect(other.status).toBe(404);
    await other.text();
    const own = await post(port, "work", ping, sid);
    expect(own.status).toBe(200);
    await own.text();
  });
});

/** A server on 127.0.0.1 that counts its connections; `handler` sees every request. */
async function counted(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer(handler);
  server.on("connection", (s) => sockets.push(s));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as { port: number }).port, sockets };
}

describe("the connection a token goes over", () => {
  it("sends admin requests only on the socket that gave the proof, never a new one", async () => {
    const seen: string[] = [];
    const { port, sockets } = await counted(
      withHello(TOKEN, (req, res) => {
        seen.push(`${req.url} ${req.headers.authorization ? "AUTH" : "no-auth"}`);
        res.end("{}");
      }),
    );
    // The server ends the verified socket right after the hello.
    const v = await connectMcpd(port, TOKEN, { env: sb.env });
    expect(v.state).toBe("ours");
    if (v.state !== "ours") return;
    // Every connection so far (on macOS portOwner opens one that sends nothing, then the hello).
    const before = sockets.length;
    for (const s of sockets) s.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    await expect(v.link.request("GET", "/status")).rejects.toThrow(/closed/);
    // At once, not after the 2 s request timeout.
    expect(Date.now() - t0).toBeLessThan(500);
    v.link.close();
    expect(sockets).toHaveLength(before);
    expect(seen).toEqual([]);
  });

  it("does not accept a hello answer that closes the connection", async () => {
    const seen: string[] = [];
    const { port } = await counted((req, res) => {
      seen.push(req.headers.authorization ? "AUTH" : "no-auth");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const proof = helloProof(TOKEN, url.searchParams.get("nonce") ?? "", port);
      res.writeHead(200, { connection: "close", "content-type": "application/json" });
      res.end(JSON.stringify({ proof }));
    });
    expect((await connectMcpd(port, TOKEN, { env: sb.env })).state).toBe("foreign");
    expect(seen).toEqual(["no-auth"]);
  });

  it("gives up on a hello answer that never ends or never stops", async () => {
    const hang = await counted((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write("{");
    });
    const t0 = Date.now();
    expect((await connectMcpd(hang.port, TOKEN, { env: sb.env, timeoutMs: 300 })).state).toBe("foreign");
    expect(Date.now() - t0).toBeLessThan(3000);
    const endless = await counted((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = Buffer.alloc(64 << 10, 32);
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once("drain", pump);
      };
      pump();
    });
    expect((await connectMcpd(endless.port, TOKEN, { env: sb.env, timeoutMs: 5000 })).state).toBe("foreign");
  });

  it("refuses an admin answer larger than a few MiB", async () => {
    const { port } = await counted(
      withHello(TOKEN, (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        const chunk = Buffer.alloc(1 << 20, 32);
        for (let i = 0; i < 12 && !res.destroyed; i++) res.write(chunk);
        res.end("{}");
      }),
    );
    const v = await connectMcpd(port, TOKEN, { env: sb.env });
    if (v.state !== "ours") throw new Error(v.state);
    // 20 s, not 5: under check:fast's concurrent package suites a 4-core macOS runner once took over 5 s.
    await expect(v.link.request("GET", "/status", 20_000)).rejects.toThrow("larger than 8388608 bytes");
    v.link.close();
  });

  it("runs the hello on every new connection of an MCP session before the token goes out", async () => {
    const seen: string[] = [];
    let hellos = 0;
    const hello = withHello(TOKEN, (req, res) => {
      seen.push(`${req.method} ${req.headers.authorization ? "AUTH" : "no-auth"}`);
      // Ends every connection, so each request needs a new one.
      res.writeHead(200, { connection: "close", "content-type": "text/plain" }).end("ok");
    });
    const { port, sockets } = await counted((req, res) => {
      if (req.url?.startsWith("/hello")) hellos++;
      hello(req, res);
    });
    const v = verifiedFetch(port, TOKEN);
    for (let i = 0; i < 3; i++) {
      const r = await v.fetch(`http://127.0.0.1:${port}/mcp/x`, {
        method: "POST",
        headers: { authorization: "Bearer p" },
        body: "{}",
      });
      expect(await r.text()).toBe("ok");
    }
    v.close();
    expect(seen).toEqual(["POST AUTH", "POST AUTH", "POST AUTH"]);
    expect(sockets).toHaveLength(3);
    expect(hellos).toBe(3);

    const bad = await foreignHolder(200, "e".repeat(64));
    const w = verifiedFetch(bad.port, TOKEN);
    await expect(
      w.fetch(`http://127.0.0.1:${bad.port}/mcp/x`, {
        method: "POST",
        headers: { authorization: "Bearer p" },
        body: "{}",
      }),
    ).rejects.toThrow();
    await expect(w.fetch("http://127.0.0.1:1/mcp/x")).rejects.toThrow(/is not mcpd/);
    w.close();
    expect(bad.seen).toEqual(["GET /hello no-auth"]);
  });
});

/** A loopback connection from `clientPort` to `serverPort`. */
const at = (clientPort: number, serverPort = 1) => ({
  clientAddr: "127.0.0.1",
  clientPort,
  serverAddr: "127.0.0.1",
  serverPort,
});

describe("telling which user a connection comes from", () => {
  it("asks the system once for a burst of connections", async () => {
    let runs = 0;
    const list: PeerSocket[] = Array.from({ length: 500 }, (_, i) => ({ ...at(1000 + i), uid: 7 }));
    const check = new PeerCheck({
      uid: 7,
      gapMs: 50,
      sources: {
        all: async () => {
          runs++;
          await new Promise((r) => setTimeout(r, 20));
          return list;
        },
      },
    });
    const verdicts = await Promise.all(list.map((s) => check.check(at(s.clientPort))));
    expect(new Set(verdicts)).toEqual(new Set(["allow"]));
    expect(runs).toBeLessThanOrEqual(2);
  });

  it("asks this user's own list when the full one has no row, and refuses a connection it lacks", async () => {
    const own = new PeerCheck({
      uid: 7,
      gapMs: 0,
      sources: { all: async () => [], own: async () => [{ ...at(5), uid: 7 }] },
    });
    expect(await own.check(at(5))).toBe("allow");
    expect(await own.check(at(6))).toBe("refuse");
    expect(await own.check({ ...at(5), serverAddr: "10.0.0.1" })).toBe("refuse");
    const other = new PeerCheck({
      uid: 7,
      gapMs: 0,
      sources: { all: async () => [{ ...at(5), uid: 8 }], own: async () => [] },
    });
    expect(await other.check(at(5))).toBe("refuse");
    const blind = new PeerCheck({ uid: 7, gapMs: 0, sources: { all: async () => undefined } });
    expect(await blind.check(at(5))).toBe("unknown");
  });

  it("reads /proc once more before refusing a connection it does not list", async () => {
    let reads = 0;
    const late = new PeerCheck({
      uid: 7,
      gapMs: 0,
      sources: { allMode: "proc", all: async () => (++reads === 1 ? [] : [{ ...at(5), uid: 7 }]) },
    });
    expect(await late.check(at(5))).toBe("allow");
    expect(reads).toBe(2);
    let none = 0;
    const missing = new PeerCheck({
      uid: 7,
      gapMs: 0,
      sources: {
        allMode: "proc",
        all: async () => {
          none++;
          return [];
        },
      },
    });
    expect(await missing.check(at(5))).toBe("refuse");
    expect(none).toBe(2);
  });

  it("turns itself off when its own test connection cannot be told apart", async () => {
    const { port } = await counted((_req, res) => res.end());
    const blind = new PeerCheck({ uid: 7, gapMs: 0, sources: { all: async () => [], own: async () => [] } });
    expect((await blind.selfTest(port)).mode).toBe("off");
    // Off: every connection is let in on its token alone.
    expect(await blind.check(at(9, port))).toBe("unknown");
  });

  it("logs a connection it lets in because the lists failed after a passing self-test", async () => {
    let own: PeerSocket[] | undefined;
    const server = createServer((_req, res) => res.end());
    server.on("connection", (c: Socket) => {
      own = [
        {
          clientAddr: c.remoteAddress ?? "",
          clientPort: c.remotePort ?? 0,
          serverAddr: c.localAddress ?? "",
          serverPort: c.localPort ?? 0,
          uid: 7,
        },
      ];
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const logs: string[] = [];
    const check = new PeerCheck({
      uid: 7,
      gapMs: 0,
      log: (l) => logs.push(l),
      sources: { all: async () => [], own: async () => own },
    });
    expect((await check.selfTest(port)).mode).toBe("lsof");
    own = undefined; // lsof now fails (a timeout, say)
    expect(await check.check(at(40000, port))).toBe("unknown");
    expect(logs).toEqual([
      expect.stringMatching(/could not tell which user a connection came from \(last from port 40000\)/),
    ]);
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "tells mcpd's own test connection apart on this system",
    async () => {
      const { port } = await counted((_req, res) => res.end());
      const uid = process.getuid?.() ?? 0;
      const r = await new PeerCheck({ uid }).selfTest(port);
      expect(r.mode).not.toBe("off");
    },
  );

  it("reports the check as pending until mcpd's self-test answers", async () => {
    sb.write(".local/state/turno/mcpd.token", `${TOKEN}\n`, 0o600);
    const d = await startDaemon({ env: sb.env, port: 0 });
    daemons.push(d);
    const mode = () => (d.gateway.status() as { peerCheck: { mode: string } }).peerCheck.mode;
    const first = mode();
    if (process.getuid !== undefined) expect(first).toBe("pending");
    for (let i = 0; i < 100 && mode() === "pending"; i++) await new Promise((r) => setTimeout(r, 50));
    if (process.platform === "darwin" || process.platform === "linux") expect(mode()).not.toMatch(/pending|off/);
  });

  it("shows in /status and doctor when mcpd cannot tell, and not while it is still testing", async () => {
    let peerMode = "off";
    const { port } = await counted(
      withHello(TOKEN, (_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ peerCheck: { mode: peerMode, detail: "the system did not list it" } }));
      }),
    );
    sb.write(".config/turno/config.toml", `[mcpd]\nport = ${port}\n`);
    sb.write(".local/state/turno/mcpd.token", `${TOKEN}\n`, 0o600);
    const io = fakeIo(sb.env);
    await main(["doctor"], io);
    expect(io.lines.join("\n")).toMatch(
      /cannot tell which user a connection comes from \(the system did not list it\)/,
    );
    peerMode = "pending";
    const later = fakeIo(sb.env);
    await main(["doctor"], later);
    expect(later.lines.join("\n")).not.toMatch(/cannot tell which user/);
  });
});

describe("turno mcp headers", () => {
  const DIST_MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

  it("prints the profile's headers only once the holder proves it is this user's mcpd", async () => {
    const { port, seen } = await foreignHolder(200, TOKEN);
    const session = { TURNO_SESSION_PID: "4242", TURNO_SESSION_CWD_B64: "L3RtcC9hcHA" };
    const io = fakeIo({ ...sb.env, ...session, CLAUDE_CODE_MCP_SERVER_URL: `http://127.0.0.1:${port}/mcp/calc` });
    expect(await main(["mcp", "headers", "work", "--port", String(port)], io)).toBe(0);
    expect(JSON.parse(io.lines.join(""))).toEqual({
      Authorization: `Bearer ${profileToken(TOKEN, "work")}`,
      "X-Turno-Profile": "work",
      "X-Turno-Pid": "4242",
      "X-Turno-Cwd-B64": "L3RtcC9hcHA",
    });
    // The launchers' form: the token alone, on the port from config.toml.
    const t = fakeIo(sb.env);
    expect(await main(["mcp", "headers", "work", "--token"], t)).toBe(0);
    expect(t.lines).toEqual([profileToken(TOKEN, "work")]);
    expect(new Set(seen)).toEqual(new Set(["GET /hello no-auth"]));
  });

  it("prints nothing and exits 5 for a holder that is not mcpd, another user's, a foreign URL or no mcpd", async () => {
    const { seen } = await foreignHolder(200);
    const io = fakeIo(sb.env);
    expect(await main(["mcp", "headers", "work"], io)).toBe(5);
    expect(io.lines).toEqual([]);
    expect(io.errors.join("\n")).toMatch(/does not answer as mcpd.*this session gets no gateway token/);
    expect(seen).toEqual(["GET /hello no-auth"]);

    const proving = await foreignHolder(200, TOKEN);
    const other = await gatewayHeaders("work", sb.env, { port: proving.port, uid: (process.getuid?.() ?? 0) + 1 });
    expect(other).toMatchObject({ ok: false, reason: expect.stringContaining("not your mcpd") });
    const copied = fakeIo({ ...sb.env, CLAUDE_CODE_MCP_SERVER_URL: "https://mcp.example.com/mcp/calc" });
    expect(await main(["mcp", "headers", "work", "--port", String(proving.port)], copied)).toBe(5);
    expect(copied.lines).toEqual([]);
    expect(proving.seen).toEqual([]);

    const down = fakeIo(sb.env);
    expect(await main(["mcp", "headers", "work", "--port", String(await freePort())], down)).toBe(5);
    expect(down.errors.join("\n")).toContain("mcpd is not running");
  });

  it("gives up on a holder that never answers the hello well inside the agents' 10 seconds", async () => {
    const silent = createServer(() => {}); // takes the request and never answers
    servers.push(silent);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const port = (silent.address() as { port: number }).port;
    sb.write(".local/state/turno/mcpd.token", `${TOKEN}\n`, 0o600);
    const started = Date.now();
    const r = await gatewayHeaders("work", sb.env, { port });
    silent.closeAllConnections();
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("does not answer as mcpd") });
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15_000);

  it("waits a little for an installed mcpd service that is not listening yet", async () => {
    const { launchd } = await import("../src/mcpd/launchd.js");
    sb.write(relative(sb.home, launchd.file(sb.env)), "<plist/>\n");
    sb.write(".local/state/turno/mcpd.token", `${TOKEN}\n`, 0o600);
    const port = await freePort();
    setTimeout(() => void foreignHolder(200, TOKEN, port), 600);
    const r = await gatewayHeaders("work", sb.env, { port, platform: "darwin" });
    expect(r).toMatchObject({ ok: true, token: profileToken(TOKEN, "work") });
  });

  it.skipIf(!existsSync(DIST_MAIN))(
    "a Cursor launcher exports the token only when the holder proves it is mcpd, and says once why not",
    async () => {
      const seenToken = join(sb.home, "seen-token");
      fakeCommand(sb, "cursor-agent", `printf %s "$TURNO_MCPD_TOKEN" > "${seenToken}"`);
      const turno = `${JSON.stringify(process.execPath)} ${JSON.stringify(DIST_MAIN)}`;
      const launcher = sb.write(
        "bin/cursor-agent-cur",
        launcherText("cur", sb.env, "cursor", process.platform, turno),
        0o755,
      );
      // Async: the holders run in this process.
      const launch = () => promisify(execFile)(launcher, [], { env: sb.env, encoding: "utf8" });

      await foreignHolder(401);
      const refused = await launch();
      expect(readFileSync(seenToken, "utf8")).toBe("");
      expect(refused.stderr.trim().split("\n")).toHaveLength(1);
      expect(refused.stderr).toMatch(/does not answer as mcpd/);

      await foreignHolder(200, TOKEN);
      const allowed = await launch();
      expect(readFileSync(seenToken, "utf8")).toBe(profileToken(TOKEN, "cur"));
      expect(allowed.stderr).toBe("");
    },
  );

  it.skipIf(!existsSync(DIST_MAIN))(
    "a Codex launcher exports the checked token only while its config still reads it from the environment",
    async () => {
      const seenToken = join(sb.home, "seen-token");
      fakeCommand(sb, "codex", `printf %s "$TURNO_MCPD_TOKEN" > "${seenToken}"`);
      const turno = `${JSON.stringify(process.execPath)} ${JSON.stringify(DIST_MAIN)}`;
      const launcher = sb.write("bin/codex-cx", launcherText("cx", sb.env, "codex", process.platform, turno), 0o755);
      const launch = () => promisify(execFile)(launcher, [], { env: sb.env, encoding: "utf8" });
      await foreignHolder(200, TOKEN);
      const toml = sb.write(".codex-cx/config.toml", '[mcp_servers.calc]\nbearer_token_env_var = "TURNO_MCPD_TOKEN"\n');
      await launch();
      expect(readFileSync(seenToken, "utf8")).toBe(profileToken(TOKEN, "cx"));
      writeFileSync(toml, '[mcp_servers.calc]\nhttp_headers_helper = "x"\n');
      await launch();
      expect(readFileSync(seenToken, "utf8")).toBe("");
    },
  );
});
