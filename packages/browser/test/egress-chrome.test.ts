import { type Server, createServer } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExit } from "../src/exits.js";
import { addIdentity } from "../src/identities.js";
import { writeIdentitySettings } from "../src/settings.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type FakeSecretStore, fakeSecretStore } from "./helpers/fake-secret-store.js";
import { localProxy } from "./helpers/local-proxy.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * identity.json `egress` against a real Google Chrome, through the built server: the exit the
 * rotation chooses is the one the traffic leaves through, and `browser_probe` hits the same exit
 * without typing anything. The exit is a proxy the test starts on 127.0.0.1 (never a real proxy
 * service), so landing in `proxy.seen.relayed` is the proof the request went through it.
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const bin = join(pkg, "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const PASSWORD = "Ex1t pass&<word>";

const servers: Server[] = [];
const sockets = new Set<Socket>();
const running: StdioClientTransport[] = [];
let sb: Sandbox;
let store: FakeSecretStore;

beforeEach(() => {
  sb = sandbox();
  store = fakeSecretStore(sb);
});
afterEach(async () => {
  for (const t of running.splice(0)) await t.close().catch(() => {});
  await stopSandboxProcesses(sb.home);
  for (const s of sockets) s.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)));
  sb.cleanup();
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.on("connection", (s) => {
    s.on("error", () => {});
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as { port: number }).port;
}

async function start(id: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless"],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "egress-chrome", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  return { text, error: Boolean(res.isError) };
}

/** A page that answers 200 and nothing else: the probe only needs an answer and a field. */
async function plainSite() {
  const port = await listen(
    createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!doctype html><title>exit</title><form><input name="usuario"><input type="password"></form>');
    }),
  );
  return { url: `http://127.0.0.1:${port}/probe` };
}

describe.skipIf(reason)("identity.json egress with a real Chrome and a local proxy", () => {
  it("sends the navigate and the probe through the exit the rotation chose", async () => {
    const proxy = await localProxy("alice", PASSWORD, listen);
    store.write("turno-exit-office", PASSWORD);
    writeExit("office", { server: proxy.server, username: "alice", password: "keychain:turno-exit-office" }, sb.env);
    addIdentity("eg", sb.env);
    writeIdentitySettings("eg", { egress: { rotation: "single", rows: ["office"] } }, sb.env);
    const site = await plainSite();
    const client = await start("eg");
    const nav = await call(client, "browser_navigate", { url: site.url });
    expect(nav.error, nav.text).toBe(false);
    expect(proxy.seen.relayed).toContain("/probe");
    expect(proxy.seen.wrongCredentials).toBe(0);
    // The probe goes through the same launch, so through the same exit, typing nothing.
    proxy.seen.relayed.length = 0;
    const probe = await call(client, "browser_probe", { url: site.url });
    expect(probe.error, probe.text).toBe(false);
    expect(probe.text).toMatch(/"verdict":"form"/);
    expect(proxy.seen.relayed).toContain("/probe");
    // The shape reports the recorded launch and the exit that launch used, never a secret.
    const shape = await call(client, "browser_shape");
    expect(shape.error, shape.text).toBe(false);
    expect(shape.text).toContain('"used":"office"');
    expect(shape.text).not.toContain(PASSWORD);
    expect(shape.text).not.toContain("keychain:");
  });

  it("fails loud before launch when the identity asks for egress but no exit is usable", async () => {
    addIdentity("none", sb.env);
    writeIdentitySettings("none", { egress: { rotation: "single", rows: ["missing"] } }, sb.env);
    const site = await plainSite();
    const r = await call(await start("none"), "browser_navigate", { url: site.url });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/no usable exit for "none"/);
    expect(r.text).not.toMatch(/keychain:/);
  });
});
