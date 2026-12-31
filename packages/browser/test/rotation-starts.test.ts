import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Engine } from "../src/engine.js";
import type { LaunchKind } from "../src/exits.js";
import { createHost, serve, shareHost } from "../src/host.js";
import { TURNO_TOOLS } from "../src/tools.js";
import { type McpConfig, upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The rotation's rule in a server: the exit changes on each new start and nothing inside one moves
 * it. A background server (what `do`, `--connect` and teach start) is a new start whatever its
 * client's name; an agent's own server is not. No browser runs: the engine records the launch kind
 * it is given, reports the exit a rotation would have chosen, and fails the launch.
 */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

async function config(): Promise<McpConfig> {
  return await upstream().tools.resolveCLIConfigForMCP({ browser: "chrome", userDataDir: `${sb.home}/profile` }, {});
}

function recordingEngine(): Engine & { kinds: (LaunchKind | undefined)[] } {
  const kinds: (LaunchKind | undefined)[] = [];
  return {
    id: "chrome",
    kinds,
    async launch(request) {
      kinds.push(request.launchKind);
      // The rotation chose a row (the start is spent from here), then the launch fails.
      request.exitPlan?.chosen?.("office");
      throw new Error("no browser in this test");
    },
  };
}

async function client(name: string, connect: (transport: InMemoryTransport) => Promise<unknown>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connect(serverSide);
  const c = new Client({ name, version: "0.0.0" });
  await c.connect(clientSide);
  return c;
}

const navigate = (c: Client) => c.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });

const host = async (engine: Engine) =>
  createHost({ config: await config(), cliOptions: {}, turnoTools: TURNO_TOOLS, engine });

/** The kinds a background server gives its launches, for clients that connect one after the other. */
async function background(names: string[], calls = 2): Promise<(LaunchKind | undefined)[]> {
  const engine = recordingEngine();
  const shared = shareHost(await host(engine));
  try {
    for (const name of names) {
      const c = await client(name, (t) => shared.connect(t));
      for (let i = 0; i < calls; i++) await navigate(c);
      await c.close();
    }
  } finally {
    await shared.dispose();
  }
  return engine.kinds;
}

/** The first launch is a new start; every later one keeps the exit. */
function startThenKeep(kinds: (LaunchKind | undefined)[]): void {
  expect(kinds.length).toBeGreaterThan(1);
  expect(kinds[0]).toBe("start");
  expect(kinds.slice(1)).toEqual(kinds.slice(1).map(() => "server"));
}

describe("a background server and the rotation", () => {
  it("takes the next exit on its first browser for do, and keeps it on a relaunch", async () => {
    startThenKeep(await background(["turno-browser-do"]));
  });

  it("does the same for a named agent through --connect", async () => {
    startThenKeep(await background(["an-agent"]));
  });

  it("does the same for an agent through --connect that gives no name", async () => {
    startThenKeep(await background([""]));
  });

  it("keeps the exit when an agent joins the server do started", async () => {
    const engine = recordingEngine();
    const shared = shareHost(await host(engine));
    try {
      const doClient = await client("turno-browser-do", (t) => shared.connect(t));
      await navigate(doClient);
      await doClient.close();
      const started = engine.kinds.length;
      const agent = await client("an-agent", (t) => shared.connect(t));
      await navigate(agent);
      await agent.close();
      expect(engine.kinds.length).toBeGreaterThan(started);
    } finally {
      await shared.dispose();
    }
    startThenKeep(engine.kinds);
  });
});

describe("an agent's own server and the rotation", () => {
  it("keeps the exit from its first browser on, whatever its client's name", async () => {
    for (const name of ["an-agent", "turno-browser-do", "turno-browser-connect"]) {
      const engine = recordingEngine();
      const c = await client(name, async (t) => serve(await host(engine), t));
      await navigate(c);
      await navigate(c);
      await c.close();
      expect(engine.kinds.length, name).toBeGreaterThan(1);
      expect(engine.kinds, name).toEqual(engine.kinds.map(() => "server"));
    }
  });
});
