import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EventEmitter } from "node:events";
import type { BrowserContext } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type Engine, type EngineId, type LaunchedBrowser, createEngine, refusePinnedOn } from "../src/engine.js";
import { createCamoufoxEngine, playwrightMinor } from "../src/engine-camoufox.js";
import { type EgressSettings, type ExitRecord, type LaunchKind, resolveEgressProxy, writeExit } from "../src/exits.js";
import { createHost, type SharedHost, serve, shareHost } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { chromeProxy } from "../src/network-chrome.js";
import { readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { TURNO_TOOLS } from "../src/tools.js";
import { type McpConfig, upstream } from "../src/upstream.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * A server keeps its own exit: it spends its start only when the rotation chose a row, and every
 * later browser goes out through that row whatever moved the rotation meanwhile. No browser runs:
 * the engine resolves the proxy with the chrome engine's own code (`chromeProxy`), records the row,
 * and fails the launch, as a Chrome that crashes at start would.
 */

const office: ExitRecord = { server: "http://192.0.2.10:8080", kind: "isp" };
const peer: ExitRecord = { server: "http://192.0.2.11:8080", kind: "isp" };
const roundRobin: EgressSettings = { rotation: "round-robin", rows: ["office", "peer"] };

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

interface Launch {
  kind?: LaunchKind;
  pinned?: string;
  row?: string;
  error?: string;
}

function identity(egress: EgressSettings): { id: string; env: NodeJS.ProcessEnv } {
  addIdentity("work", sb.env);
  writeIdentitySettings("work", { egress }, sb.env);
  writeExit("office", office, sb.env);
  writeExit("peer", peer, sb.env);
  return { id: "work", env: sb.env };
}

/** identity.json of the identity, which this test always wrote. */
function settingsOf(who: { id: string; env: NodeJS.ProcessEnv }) {
  const settings = readIdentitySettings(who.id, who.env);
  if (!settings) throw new Error(`identity "${who.id}" has no identity.json`);
  return settings;
}

/**
 * Resolves each launch's proxy as the chrome engine does, then fails it. `proxyFlag(n)`: launch n
 * carries a proxy of the server's own, which the chrome engine refuses beside egress before it
 * chooses an exit.
 */
function exitEngine(proxyFlag: (n: number) => boolean = () => false): Engine & { launches: Launch[] } {
  const launches: Launch[] = [];
  return {
    id: "chrome",
    launches,
    async launch(request) {
      const launch: Launch = { kind: request.launchKind, pinned: request.exitPlan?.pinned };
      launches.push(launch);
      const who = request.identity;
      if (!who) throw new Error("this test launches an identity");
      const lo = request.config.browser.launchOptions;
      const args = proxyFlag(launches.length) ? ["--proxy-server=http://192.0.2.99:8080"] : [];
      const config = { ...request.config, browser: { ...request.config.browser, launchOptions: { ...lo, args } } };
      try {
        const network = await chromeProxy(
          settingsOf(who),
          config,
          who.env,
          () => {},
          who.id,
          request.launchKind,
          request.exitPlan,
        );
        launch.row = network.exit;
      } catch (error) {
        launch.error = (error as Error).message;
        throw error;
      }
      throw new Error("no browser in this test: it failed after its exit was chosen");
    },
  };
}

async function config(): Promise<McpConfig> {
  // The output folder too: a navigate that succeeds writes its page snapshot there.
  return await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: `${sb.home}/profile`, outputDir: `${sb.home}/output` },
    {},
  );
}

/** A background server of the identity, and one client of it that navigates once per call. */
async function background(engine: Engine, who: { id: string; env: NodeJS.ProcessEnv }) {
  const host = createHost({ config: await config(), cliOptions: {}, turnoTools: TURNO_TOOLS, engine, identity: who });
  const shared: SharedHost = shareHost(host);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await shared.connect(serverSide);
  const client = new Client({ name: "an-agent", version: "0.0.0" });
  await client.connect(clientSide);
  /** One navigate: it fails unless `fails` is false, for the one test whose browser opens. */
  const navigate = async (fails = true): Promise<string> => {
    const result = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
    expect(result.isError === true, JSON.stringify(result.content)).toBe(fails);
    return JSON.stringify(result.content);
  };
  // In the background server's order: the shared browser, the live view, then the host.
  const dispose = async () => {
    await client.close().catch(() => {});
    await shared.dispose();
    await host.live?.close();
    host.close?.();
  };
  return { navigate, dispose };
}

/** A hand login of the identity, a new start of its rotation: the row it went out through. */
async function handLogin(who: { id: string; env: NodeJS.ProcessEnv }): Promise<string | undefined> {
  const settings = settingsOf(who);
  return (await resolveEgressProxy(who.id, settings.proxy, settings.egress, who.env, () => {}, "login"))?.row;
}

describe("a server spends its start only on a real choice", () => {
  it("a first launch refused before an exit was chosen leaves the start for the next launch", async () => {
    const who = identity(roundRobin);
    const engine = exitEngine((n) => n === 1);
    const server = await background(engine, who);
    try {
      await server.navigate();
      await server.navigate();
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches[0]?.error).toMatch(/egress and a proxy of the server's own/);
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["start", undefined, undefined],
      ["start", undefined, "office"],
      ["server", "office", "office"],
    ]);
    // The second launch was the start that moved the rotation: the next new start takes peer.
    expect(await handLogin(who)).toBe("peer");
  });

  it("a launch that fails after its exit was chosen spent the start: the retry keeps that exit", async () => {
    const who = identity(roundRobin);
    const engine = exitEngine();
    const server = await background(engine, who);
    try {
      await server.navigate();
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["start", undefined, "office"],
      ["server", "office", "office"],
    ]);
    // The retry did not move the rotation: one start, so the next new start takes peer.
    expect(await handLogin(who)).toBe("peer");
  });
});

/** A browser that opens and reports itself open while `open()` says so: nothing runs behind it. */
function fakeBrowser(open: () => boolean): LaunchedBrowser {
  const paused = { pausedDetails: () => null };
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page],
    newPage: async () => page,
    browser: () => null,
    debugger: Object.assign(() => paused, paused),
    newCDPSession: async () => {
      throw new Error("no CDP in this test");
    },
  });
  const page = Object.assign(new EventEmitter(), {
    goto: async () => null,
    waitForLoadState: async () => undefined,
    ariaSnapshot: async () => "",
    title: async () => "",
    url: () => "about:blank",
    isClosed: () => false,
    close: async () => {},
    frames: () => [],
    mainFrame: () => undefined,
    consoleMessages: async () => [],
    pageErrors: async () => [],
    requests: async () => [],
    context: () => context,
  });
  return {
    engine: "chrome",
    context: context as unknown as BrowserContext,
    isOpen: open,
    async close() {
      context.emit("close");
    },
  };
}

describe("a server whose identity had no egress", () => {
  it("takes its start on the first browser after egress was added", async () => {
    addIdentity("work", sb.env);
    writeExit("office", office, sb.env);
    writeExit("peer", peer, sb.env);
    const who = { id: "work", env: sb.env };
    let open = true;
    const launches: Launch[] = [];
    const opened: LaunchedBrowser[] = [];
    // The chrome engine's own proxy step: with no egress it chooses nothing and the browser opens;
    // with a row chosen the launch fails, as a Chrome that crashes at start would.
    const engine: Engine = {
      id: "chrome",
      async launch(request) {
        const launch: Launch = { kind: request.launchKind, pinned: request.exitPlan?.pinned };
        launches.push(launch);
        try {
          const network = await chromeProxy(
            settingsOf(who),
            request.config,
            who.env,
            () => {},
            who.id,
            request.launchKind,
            request.exitPlan,
          );
          launch.row = network.exit;
        } catch (error) {
          launch.error = (error as Error).message;
          throw error;
        }
        if (launch.row) throw new Error("no browser in this test: it failed after its exit was chosen");
        const browser = fakeBrowser(() => open);
        opened.push(browser);
        return browser;
      },
    };
    const server = await background(engine, who);
    try {
      await server.navigate(false);
      // The browser closed (idle limit, a crash), and the person gave the identity a rotation meanwhile.
      open = false;
      const first = opened[0];
      if (!first) throw new Error("the first browser did not open");
      (first.context as unknown as EventEmitter).emit("close");
      writeIdentitySettings("work", { egress: roundRobin }, sb.env);
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(launches.map((l) => [l.kind, l.pinned, l.row, l.error])).toEqual([
      ["start", undefined, undefined, undefined],
      ["start", undefined, "office", undefined],
    ]);
    // That launch was the start: the next new start takes peer.
    expect(await handLogin(who)).toBe("peer");
  });
});

describe("a server's own exit outlives its browser", () => {
  it("keeps the row after the browser closed, unreported and then reported", async () => {
    const who = identity(roundRobin);
    let open = true;
    const launches: Launch[] = [];
    const opened: LaunchedBrowser[] = [];
    // Reports the row a rotation chose, then opens a browser that nothing runs behind.
    const engine: Engine = {
      id: "chrome",
      async launch(request) {
        launches.push({ kind: request.launchKind, pinned: request.exitPlan?.pinned });
        request.exitPlan?.chosen?.("office");
        open = true;
        const browser = fakeBrowser(() => open);
        opened.push(browser);
        return browser;
      },
    };
    const server = await background(engine, who);
    try {
      await server.navigate(false);
      // Closed before it was reported (the host finds it not open on the next call).
      open = false;
      await server.navigate(false);
      // Closed and reported: its context fires "close".
      open = false;
      const second = opened[1];
      if (!second) throw new Error("the second browser did not open");
      (second.context as unknown as EventEmitter).emit("close");
      await server.navigate(false);
    } finally {
      await server.dispose();
    }
    expect(launches.map((l) => [l.kind, l.pinned])).toEqual([
      ["start", undefined],
      ["server", "office"],
      ["server", "office"],
    ]);
  });
});

describe("a server's later browser takes the server's own exit", () => {
  it("names its exit when its identity lost egress, even beside a proxy of the server's own", async () => {
    // The second launch carries --proxy-server: with egress gone, that flag is no clash, and the
    // launch fails on the server's exit, not on "both set".
    const who = identity(roundRobin);
    const engine = exitEngine((n) => n === 2);
    const server = await background(engine, who);
    try {
      await server.navigate();
      writeIdentitySettings("work", { egress: null }, sb.env);
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["start", undefined, "office"],
      ["server", "office", undefined],
    ]);
    expect(engine.launches[1]?.error).toMatch(
      /exit "office", which this server of "work" went out through, is gone: identity\.json has no egress rotation now\. Stop the server and start it again/,
    );
  });

  it("after a hand login moved the rotation while the server's browser was closed", async () => {
    const who = identity(roundRobin);
    const engine = exitEngine();
    const server = await background(engine, who);
    try {
      await server.navigate();
      expect(await handLogin(who)).toBe("peer");
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => l.row)).toEqual(["office", "office"]);
  });

  it("an agent's own server keeps its own exit after a hand login moved the rotation", async () => {
    // An own server (`serve(host)`, no background server): its first browser takes the row the
    // rotation is on without moving it, so the first hand login also takes office and only the
    // second one moves the rotation to peer.
    const who = identity(roundRobin);
    const engine = exitEngine();
    const host = createHost({ config: await config(), cliOptions: {}, turnoTools: TURNO_TOOLS, engine, identity: who });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await serve(host, serverSide);
    const client = new Client({ name: "an-agent", version: "0.0.0" });
    await client.connect(clientSide);
    const navigate = async () => {
      const result = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
      expect(result.isError, JSON.stringify(result.content)).toBe(true);
    };
    try {
      await navigate();
      expect(await handLogin(who)).toBe("office");
      expect(await handLogin(who)).toBe("peer");
      await navigate();
    } finally {
      await client.close().catch(() => {});
      // Closed as the background server closes its host: the live view, then the stderr redactor.
      await host.live?.close().catch(() => {});
      host.close?.();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["server", undefined, "office"],
      ["server", "office", "office"],
    ]);
  });

  it("after a sticky rotation's TTL passed", async () => {
    // A 1 ms TTL. The server starts while office is disabled and goes out through peer; office is
    // enabled again, and once the TTL passed the rotation would answer office.
    const who = identity({ rotation: "sticky", rows: ["office", "peer"], stickyTtl: "1" });
    writeExit("office", { ...office, enabled: false }, sb.env);
    const engine = exitEngine();
    const server = await background(engine, who);
    try {
      await server.navigate();
      writeExit("office", office, sb.env);
      const at = Date.now();
      while (Date.now() - at < 5) await new Promise((resolve) => setTimeout(resolve, 1));
      expect(await handLogin(who)).toBe("office");
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.row])).toEqual([
      ["start", "peer"],
      ["server", "peer"],
    ]);
  });

  it("fails loud, naming the exit, when the server's own exit can no longer be used", async () => {
    const who = identity(roundRobin);
    const engine = exitEngine();
    const server = await background(engine, who);
    let refused = "";
    try {
      await server.navigate();
      writeExit("office", { ...office, enabled: false }, sb.env);
      refused = await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["start", undefined, "office"],
      ["server", "office", undefined],
    ]);
    // Never peer, the other usable row: the call fails and says why.
    expect(engine.launches[1]?.error).toMatch(
      /exit "office", which this server of "work" went out through, cannot be used now \(disabled\): stop the server and start it again to take the rotation's next exit/,
    );
    expect(refused).toMatch(/exit \\"office\\"/);
  });
});

/**
 * The same rule through the real engines, still with no browser: each launch fails right after the
 * rotation chose its row, at the secret read, before the profile lock and before the browser. The
 * test setup's secret store stand-in refuses every read, and every exit's password names an item
 * that does not exist, as a second guard. Camoufox is a script that
 * prints a version, with a stock Playwright that is never asked to launch.
 */
describe.skipIf(process.platform === "win32")("the real engines keep the server's own exit", () => {
  const locked = (record: ExitRecord, row: string): ExitRecord => ({
    ...record,
    username: "me",
    password: `keychain:turno-exit-absent-${row}`,
  });

  /** The identity over three exits whose secrets are missing, and the engine flags of `engine`. */
  function lockedIdentity(engine: "chrome" | "camoufox"): { id: string; env: NodeJS.ProcessEnv } {
    let env = sb.env;
    if (engine === "camoufox") {
      const exe = sb.write("camoufox/camoufox-bin", "#!/bin/sh\necho 'Camoufox 135.0'\n");
      chmodSync(exe, 0o755);
      const core = join(sb.home, "playwright-core");
      sb.write(
        "playwright-core/package.json",
        JSON.stringify({ name: "playwright-core", version: `${playwrightMinor()}.0`, main: "index.js" }),
      );
      sb.write("playwright-core/index.js", "module.exports = { firefox: {} };\n");
      env = { ...env, TURNO_CAMOUFOX_PATH: exe, TURNO_PLAYWRIGHT_CORE: core };
    }
    addIdentity("work", env);
    writeIdentitySettings("work", { egress: { rotation: "round-robin", rows: ["office", "peer", "home"] } }, env);
    writeExit("office", locked(office, "office"), env);
    writeExit("peer", locked(peer, "peer"), env);
    writeExit("home", locked({ server: "http://192.0.2.12:8080", kind: "isp" }, "home"), env);
    return { id: "work", env };
  }

  /** The real engine, with each launch's kind, pin, the row `chosen` reported, and its error. */
  async function observed(engine: "chrome" | "camoufox"): Promise<Engine & { launches: Launch[] }> {
    const real = createEngine(await config(), engine === "camoufox" ? { engine: "camoufox" } : {});
    const launches: Launch[] = [];
    return {
      ...real,
      launches,
      async launch(request) {
        const launch: Launch = { kind: request.launchKind, pinned: request.exitPlan?.pinned };
        launches.push(launch);
        const plan = request.exitPlan;
        const chosen = (row: string) => {
          launch.row = row;
          plan?.chosen?.(row);
        };
        try {
          return await real.launch({ ...request, ...(plan ? { exitPlan: { ...plan, chosen } } : {}) });
        } catch (error) {
          launch.error = (error as Error).message;
          throw error;
        }
      },
    };
  }

  it.each(["chrome", "camoufox"] as const)(
    "%s: the relaunch goes out through the server's row after a hand login moved the rotation",
    async (name) => {
      const who = lockedIdentity(name);
      const engine = await observed(name);
      const server = await background(engine, who);
      try {
        await server.navigate();
        // The hand login takes the next row, then fails at its own secret read.
        await expect(handLogin(who)).rejects.toThrow(/exit "peer"/);
        await server.navigate();
      } finally {
        await server.dispose();
      }
      expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
        ["start", undefined, "office"],
        ["server", "office", "office"],
      ]);
      expect(engine.launches.map((l) => l.error)).toEqual([
        expect.stringMatching(/exit "office"/),
        expect.stringMatching(/exit "office"/),
      ]);
    },
  );

  it("refuses to open the server's later browser on an engine that carries no exit", async () => {
    const who = lockedIdentity("chrome");
    const marker = join(sb.home, "lightpanda-served");
    const lightpanda = sb.write(
      "lightpanda/lightpanda",
      `#!/bin/sh\nif [ "$1" = version ]; then echo 'lightpanda 0.0'; exit 0; fi\ntouch '${marker}'\nexit 1\n`,
    );
    chmodSync(lightpanda, 0o755);
    const env = { ...who.env, TURNO_LIGHTPANDA_PATH: lightpanda };
    const engine = await observed("chrome");
    const server = await background(engine, { id: who.id, env });
    try {
      await server.navigate();
      // Read mode goes out directly: it can carry no exit, so the server must not open it.
      writeIdentitySettings("work", { egress: null, engine: "lightpanda" }, env);
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["start", undefined, "office"],
      ["server", "office", undefined],
    ]);
    expect(engine.launches[1]?.error).toMatch(
      /exit "office", which this server of "work" went out through, cannot be carried by engine "lightpanda": stop the server and start it again/,
    );
    expect(existsSync(marker)).toBe(false);
  });

  it("a bad shape profile on the first launch leaves the start for the next launch", async () => {
    const who = lockedIdentity("chrome");
    sb.write(".local/share/turno/browser/shapes/bench.json", "{}");
    writeIdentitySettings("work", { shape: { profile: "bench.json" } }, who.env);
    // Broken after it was set: the launch reads it and stops before the rotation is asked.
    sb.write(".local/share/turno/browser/shapes/bench.json", "{");
    const engine = await observed("chrome");
    const server = await background(engine, who);
    try {
      await server.navigate();
      writeIdentitySettings("work", { shape: null }, who.env);
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned, l.row])).toEqual([
      ["start", undefined, undefined],
      ["start", undefined, "office"],
    ]);
    expect(engine.launches[0]?.error).toMatch(/is not valid JSON/);
    // One start moved the rotation: the next new start takes peer.
    await expect(handLogin(who)).rejects.toThrow(/exit "peer"/);
  });

  it("refuses to attach the server's later browser to a Chrome of the person's own", async () => {
    const who = lockedIdentity("chrome");
    const engine = await observed("chrome");
    const server = await background(engine, who);
    try {
      await server.navigate();
      // Refused at the pinned-engine check, before the attach engine runs; the table test below is
      // the direct cover. The target is a folder with no DevToolsActivePort, so nothing connects.
      writeIdentitySettings("work", { egress: null, attach: join(sb.home, "no-chrome-here") }, who.env);
      await server.navigate();
    } finally {
      await server.dispose();
    }
    expect(engine.launches.map((l) => [l.kind, l.pinned])).toEqual([
      ["start", undefined],
      ["server", "office"],
    ]);
    expect(engine.launches[1]?.error).toMatch(/cannot be carried by engine "attach"/);
  });

  it.each(["chrome", "camoufox"] as const)(
    "%s: a server whose identity lost egress fails loud, naming its exit, instead of going out another way",
    async (name) => {
      const who = lockedIdentity(name);
      const engine = await observed(name);
      const server = await background(engine, who);
      try {
        await server.navigate();
        // The identity now has its own proxy and no rotation. Its secret cannot be read either, so nothing
        // would start a browser here even if the launch took that proxy.
        writeIdentitySettings(
          "work",
          {
            egress: null,
            proxy: { server: "http://192.0.2.20:8080", username: "me", password: "keychain:turno-proxy-absent" },
          },
          who.env,
        );
        await server.navigate();
      } finally {
        await server.dispose();
      }
      expect(engine.launches.map((l) => [l.kind, l.pinned])).toEqual([
        ["start", undefined],
        ["server", "office"],
      ]);
      expect(engine.launches[1]?.error).toMatch(
        /exit "office", which this server of "work" went out through, is gone: identity\.json has no egress rotation now\. Stop the server and start it again/,
      );
    },
  );
});

describe.skipIf(process.platform === "win32")("Camoufox reads the pin, not the call that reports a choice", () => {
  it("a pinned launch with no egress fails loud, naming its exit, though nothing reports the choice", async () => {
    // The host always gives both; a plan with only the pin tells `pinned` and `chosen` apart.
    const exe = sb.write("camoufox/camoufox-bin", "#!/bin/sh\necho 'Camoufox 135.0'\n");
    chmodSync(exe, 0o755);
    sb.write(
      "playwright-core/package.json",
      JSON.stringify({ name: "playwright-core", version: `${playwrightMinor()}.0`, main: "index.js" }),
    );
    sb.write("playwright-core/index.js", "module.exports = { firefox: {} };\n");
    const env = { ...sb.env, TURNO_CAMOUFOX_PATH: exe, TURNO_PLAYWRIGHT_CORE: join(sb.home, "playwright-core") };
    addIdentity("work", env);
    // Its own proxy names a secret that does not exist, so a launch that took it would stop at that read.
    const proxy = { server: "http://192.0.2.20:8080", username: "me", password: "keychain:turno-proxy-absent" };
    writeIdentitySettings("work", { proxy }, env);
    const launch = createCamoufoxEngine().launch({
      config: await config(),
      clientInfo: { cwd: sb.home, clientName: "an-agent" },
      cliOptions: {},
      title: "an-agent",
      identity: { id: "work", env },
      launchKind: "server",
      exitPlan: { pinned: "office" },
    });
    await expect(launch).rejects.toThrow(
      /exit "office", which this server of "work" went out through, is gone: identity\.json has no egress rotation now/,
    );
  });
});

describe("which engines carry a server's exit", () => {
  const work = { id: "work", env: {} };
  it.each([
    ["chrome", true],
    ["camoufox", true],
    ["upstream", false],
    ["lightpanda", false],
    ["attach", false],
    ["webkit", false],
  ] as [EngineId, boolean][])("%s carries it: %s", (engine, carries) => {
    const pinned = () => refusePinnedOn(engine, { pinned: "office" }, work);
    if (carries) expect(pinned).not.toThrow();
    else
      expect(pinned).toThrow(
        `exit "office", which this server of "work" went out through, cannot be carried by engine "${engine}": stop the server and start it again`,
      );
    // Without a pin there is nothing to keep: every engine may launch.
    expect(() => refusePinnedOn(engine, {}, work)).not.toThrow();
    expect(() => refusePinnedOn(engine, undefined, work)).not.toThrow();
  });
});
