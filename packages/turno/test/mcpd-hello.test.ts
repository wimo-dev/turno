import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpdRequest } from "../src/cli/commands/mcp.js";
import { main } from "../src/cli/main.js";
import { parseManifest } from "../src/core/manifest.js";
import { DescriptionCache } from "../src/mcpd/cache.js";
import { DefaultConnector } from "../src/mcpd/connectors.js";
import { PortBusyError, type RunningDaemon, startDaemon } from "../src/mcpd/daemon.js";
import { Gateway, type GatewayOptions } from "../src/mcpd/gateway.js";
import { connectMcpd, helloProof } from "../src/mcpd/hello.js";
import { InstanceManager } from "../src/mcpd/instances.js";
import { profileToken } from "../src/mcpd/tokens.js";
import { fakeIo } from "./helpers/cli.js";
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
async function squatter(status: number, proofFrom?: string): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seen.push(`${req.method} ${url.pathname} ${req.headers.authorization === undefined ? "no-auth" : "AUTH"}`);
    const proof = proofFrom
      ? helloProof(proofFrom, url.searchParams.get("nonce") ?? "", req.socket.localPort ?? 0)
      : undefined;
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ pid: process.pid, proof }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  sb.write(".config/turno/config.toml", `[mcpd]\nport = ${port}\n`);
  sb.write(".config/turno/mcp.toml", '[server.calc]\ncommand = "calc-mcp"\n', 0o600);
  sb.write(".local/state/turno/mcpd.token", `${TOKEN}\n`, 0o600);
  return { port, seen };
}

describe("a port held by something that is not mcpd", () => {
  it.each([200, 401])(
    "gets no credential from start, doctor, refresh, logout or status (it answers %i)",
    async (status) => {
      const { seen } = await squatter(status);
      await expect(startDaemon({ env: sb.env })).rejects.toBeInstanceOf(PortBusyError);
      await main(["doctor"], fakeIo(sb.env));
      await main(["mcp", "refresh", "calc"], fakeIo(sb.env));
      // `turno mcp logout` tells mcpd through this request.
      expect(await mcpdRequest(sb.env, "POST", "/logout/calc", 2000, () => {})).toBe("down");
      const st = fakeIo(sb.env);
      expect(await main(["mcp", "daemon", "status"], st)).not.toBe(0);
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(["GET /hello no-auth"]));
    },
  );

  it("trusts only a holder that proves it holds the token", async () => {
    const { port, seen } = await squatter(200, "e".repeat(64));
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

  it.skipIf(process.getuid === undefined)("does not even send the hello to another user's process", async () => {
    const { port, seen } = await squatter(200, TOKEN);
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
  it.skipIf(process.getuid === undefined)("refuses connections from another user, the hello included", async () => {
    const self = process.getuid?.() ?? 0;
    const other = await gateway({ peerUid: async () => self + 1 });
    const hello = `/hello?nonce=${"a".repeat(64)}`;
    expect((await fetch(`http://127.0.0.1:${other}${hello}`)).status).toBe(403);
    const own = await gateway({ peerUid: async () => self });
    expect((await fetch(`http://127.0.0.1:${own}${hello}`)).status).toBe(200);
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
