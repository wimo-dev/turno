import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Engine, type LaunchRequest, createEngine } from "../src/engine.js";
import { createHost, serve } from "../src/host.js";
import { writeIdentitySettings } from "../src/settings.js";
import { TURNO_TOOLS } from "../src/tools.js";
import { type McpConfig, upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * How the host uses the engine module, without a browser: a tool an engine refuses fails
 * with the engine's reason before anything launches, also as a step of browser_batch, and the
 * engine for an identity follows its identity.json and the server flags at every call.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  vi.restoreAllMocks();
  sb.cleanup();
});

async function config(): Promise<McpConfig> {
  return await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome", userDataDir: `${sb.home}/profile` }, {});
}

function refusingEngine(refused: string): Engine & { launches: LaunchRequest[] } {
  const launches: LaunchRequest[] = [];
  return {
    id: "lightpanda",
    launches,
    refuse: (tool) => (tool === refused ? `${tool} is refused by this engine` : undefined),
    async launch(request) {
      launches.push(request);
      throw new Error("no browser in this test");
    },
  };
}

async function connect(cfg: McpConfig, engine: Engine, identity?: { id: string; env: NodeJS.ProcessEnv }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await serve(
    createHost({ config: cfg, cliOptions: {}, turnoTools: TURNO_TOOLS, engine, ...(identity ? { identity } : {}) }),
    serverSide,
  );
  const client = new Client({ name: "engine-host-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

const text = (res: unknown) => ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text).join("\n");

describe("engine refusals in the host", () => {
  it("lists WebKit's supported tools and refuses other routes before resolving the driver", async () => {
    const cfg = await config();
    const engine = createEngine(cfg, { engine: "webkit" });
    const client = await connect(cfg, engine);
    try {
      const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
      for (const tool of ["navigate", "snapshot", "click", "type", "read", "take_screenshot"])
        expect(names.has(`browser_${tool}`)).toBe(true);
      for (const tool of [
        "browser_route_rewrite",
        "browser_start_tracing",
        "browser_login",
        "browser_passkey_register",
        "browser_request_human",
      ]) {
        expect(names.has(tool)).toBe(false);
        const result = await client.callTool({ name: tool, arguments: {} });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain("WebKit");
      }
      await expect(
        engine.launch({ config: cfg, title: "test", clientInfo: { cwd: sb.home, clientName: "test" }, cliOptions: {} }),
      ).rejects.toThrow(/WebKit.*persistent profile/);
    } finally {
      await client.close();
    }
  });

  it("says at a WebKit start that keepSessionCookies has no effect there, and only the refusal when it refuses", async () => {
    const cfg = await config();
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const warned = () => lines.filter((l) => l.includes("keepSessionCookies"));
    const start = (id: string, over: Partial<McpConfig["browser"]> = {}, env = sb.env) => {
      const config = { ...cfg, browser: { ...cfg.browser, ...over } };
      return createEngine(config, { engine: "webkit" }).launch({
        config,
        title: "test",
        clientInfo: { cwd: sb.home, clientName: "test" },
        cliOptions: {},
        identity: { id, env },
      });
    };
    writeIdentitySettings("kept", { keepSessionCookies: true }, sb.env);
    // Refused by WebKit (a persistent profile, no driver) or by the host (a clash): only the refusal.
    await expect(start("kept")).rejects.toThrow(/WebKit.*persistent profile/);
    expect(warned()).toEqual([]);
    const isolated = { userDataDir: undefined, isolated: true };
    await expect(start("kept", isolated)).rejects.toThrow(/WebKit needs external playwright-core/);
    expect(warned()).toEqual([]);
    writeIdentitySettings("clash", { keepSessionCookies: true, permissions: { notifications: "deny" } }, sb.env);
    await expect(start("clash", isolated)).rejects.toThrow(/permissions/);
    expect(warned()).toEqual([]);

    // A start that goes through says it once. The driver here opens a context and no browser.
    const cache = ".cache/turno/webkit/node_modules/playwright-core";
    const version = upstream().version;
    const manifest = sb.write(`${cache}/package.json`, JSON.stringify({ name: "playwright-core", version }));
    const binary = sb.write("browser/webkit", "");
    sb.write(
      `${cache}/lib/coreBundle.js`,
      `exports.registry = { registry: { findExecutable: () => ({ executablePath: () => ${JSON.stringify(binary)} }) } };`,
    );
    sb.write(
      `${cache}/index.js`,
      "exports.webkit = { launch: async () => ({ newContext: async () => ({}), close: async () => {}, once: () => {}, isConnected: () => true }) };",
    );
    const driver = { ...sb.env, TURNO_PLAYWRIGHT_CORE: dirname(manifest) };
    const launched = await start("kept", isolated, driver);
    await launched.close();
    expect(warned()).toEqual([
      'turno-browser-mcp: keepSessionCookies has no effect with engine "webkit": WebKit does not keep session cookies across restarts, so the setting changes nothing there\n',
    ]);
    lines.length = 0;
    writeIdentitySettings("plain", { keepSessionCookies: false }, sb.env);
    await (await start("plain", isolated, driver)).close();
    expect(warned()).toEqual([]);
  });

  it("refuses a stock tool before the browser launches", async () => {
    const engine = refusingEngine("browser_take_screenshot");
    const client = await connect(await config(), engine);
    const res = await client.callTool({ name: "browser_take_screenshot", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("browser_take_screenshot is refused by this engine");
    expect(engine.launches).toEqual([]);
  });

  it("refuses a turno tool the same way", async () => {
    const engine = refusingEngine("browser_login");
    const client = await connect(await config(), engine);
    const res = await client.callTool({ name: "browser_login", arguments: { site: "example.com" } });
    expect(text(res)).toContain("browser_login is refused by this engine");
    expect(engine.launches).toEqual([]);
  });

  it("refuses a browser_batch with a refused step before the browser launches", async () => {
    const engine = refusingEngine("browser_take_screenshot");
    const client = await connect(await config(), engine);
    const res = await client.callTool({
      name: "browser_batch",
      arguments: {
        actions: [
          { tool: "browser_snapshot", arguments: {} },
          { tool: "browser_take_screenshot", arguments: {} },
        ],
      },
    });
    expect(text(res)).toContain("browser_take_screenshot is refused by this engine");
    expect(engine.launches).toEqual([]);
  });
});

describe("attach mode in the host", () => {
  it("lists none of the tools that act on the whole browser and refuses them before connecting", async () => {
    writeIdentitySettings("mine", { attach: "auto" }, sb.env);
    const engine = { ...refusingEngine("browser_run_code_unsafe"), id: "attach" as const };
    const client = await connect(await config(), engine, { id: "mine", env: sb.env });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("browser_navigate");
    for (const [tool, cap] of [
      ["browser_start_tracing", "devtools"],
      ["browser_route", "network"],
      ["browser_route_rewrite", "network"],
      ["browser_network_state_set", "network"],
      ["browser_cookie_list", "storage"],
    ] as const) {
      expect(names, tool).not.toContain(tool);
      const res = await client.callTool({ name: tool, arguments: {} });
      expect(res.isError, tool).toBe(true);
      expect(text(res), tool).toMatch(
        new RegExp(`${tool} is not available: the ${cap} capability is off \\(attach mode`),
      );
    }
    const batch = await client.callTool({
      name: "browser_batch",
      arguments: { actions: [{ tool: "browser_route", arguments: { pattern: "**/*" } }] },
    });
    expect(text(batch)).toMatch(/browser_route is not available/);
    expect(engine.launches).toEqual([]);
  });
});

describe("whole-browser capabilities in attach mode", () => {
  it("are refused when the server names them, at start and when attach is set later", async () => {
    const why = /The network tools do not go with attach mode: they act on every tab of your own Chrome/;
    const caps = await upstream().tools.resolveCLIConfigForMCP(
      { browser: "chrome", userDataDir: `${sb.home}/profile`, caps: ["network"] },
      {},
    );
    const host = (flags: { attach?: string }, identity?: { id: string; env: NodeJS.ProcessEnv }) =>
      createHost({
        config: caps,
        cliOptions: {},
        engine: createEngine(caps, flags),
        ...(identity ? { identity } : {}),
      });
    expect(() => host({ attach: "auto" })).toThrow(why);
    writeIdentitySettings("mine", { attach: "auto" }, sb.env);
    expect(() => host({}, { id: "mine", env: sb.env })).toThrow(why);

    // A server started before attach was set lists them by default: its next launch is refused.
    writeIdentitySettings("later", {}, sb.env);
    const client = await connect(await config(), createEngine(await config()), { id: "later", env: sb.env });
    writeIdentitySettings("later", { attach: "auto" }, sb.env);
    const res = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/The devtools and network tools do not go with attach mode/);
  });
});

describe("createEngine", () => {
  it("follows identity.json at every call: read mode refuses a screenshot, Chrome does not", async () => {
    const cfg = await config();
    const engine = createEngine(cfg);
    const identity = { id: "reader", env: sb.env };
    expect(engine.refuse?.("browser_take_screenshot", identity)).toBeUndefined();
    writeIdentitySettings("reader", { engine: "lightpanda" }, sb.env);
    expect(engine.refuse?.("browser_take_screenshot", identity)).toMatch(/read mode/);
    expect(engine.refuse?.("browser_snapshot", identity)).toBeUndefined();
    writeIdentitySettings("reader", { engine: null, attach: "auto" }, sb.env);
    expect(engine.refuse?.("browser_run_code_unsafe", identity)).toMatch(/attach mode/);
    expect(engine.refuse?.("browser_take_screenshot", identity)).toBeUndefined();
  });

  it("lets a server flag win over identity.json", () => {
    writeIdentitySettings("reader", { engine: "lightpanda" }, sb.env);
    return config().then((cfg) => {
      const engine = createEngine(cfg, { engine: "chrome" });
      expect(engine.refuse?.("browser_take_screenshot", { id: "reader", env: sb.env })).toBeUndefined();
      expect(createEngine(cfg, { engine: "lightpanda" }).refuse?.("browser_take_screenshot")).toMatch(/read mode/);
    });
  });

  it("refuses traces or screenshots in attach or read mode chosen by a flag, before anything starts", async () => {
    writeIdentitySettings("rec", { record: { flows: true, traces: true } }, sb.env);
    const identity = { id: "rec", env: sb.env };
    for (const [flags, why] of [
      [{ attach: "auto" }, /record\.traces do not go with attach mode: a trace or screenshot could show your own tabs/],
      [{ engine: "lightpanda" }, /record\.traces do not go with engine "lightpanda": read mode renders no page/],
    ] as const) {
      const client = await connect(await config(), createEngine(await config(), flags), identity);
      const res = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(why);
    }
    // Flows alone need neither, so they go with both.
    writeIdentitySettings("rec", { record: { flows: true } }, sb.env);
    const env = { ...sb.env, PATH: "" };
    const client = await connect(await config(), createEngine(await config(), { engine: "lightpanda" }), {
      id: "rec",
      env,
    });
    const res = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    expect(text(res)).toMatch(/read mode needs Lightpanda/);
  });

  it("reports a missing Lightpanda as a tool error with the install command", async () => {
    const env = { ...sb.env, PATH: "" };
    writeIdentitySettings("reader", { engine: "lightpanda" }, env);
    const client = await connect(await config(), createEngine(await config()), { id: "reader", env });
    const res = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/read mode needs Lightpanda.*Install it/);
  });
});
