import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Engine, type LaunchedBrowser, createEngine } from "../src/engine.js";
import type { LaunchKind } from "../src/exits.js";
import { createHost, shareHost } from "../src/host.js";
import { TURNO_TOOLS } from "../src/tools.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * A background server whose browser closed opens the next one on the exit it had: the rotation
 * moves on a new start only. Both ways a browser goes are covered: closed before Playwright reported
 * it (the host finds it not open on the next call) and closed with the report. The browser has no
 * identity and so no rotation: the engine reports the row a rotation would have chosen, and the
 * server gives it back on each later launch.
 */

const reason = chromeUnavailable();
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  // Chrome runs in this process with no identity: its caches and crash reports go to the sandbox.
  for (const k of ENV_KEYS) vi.stubEnv(k, k === "HOME" ? sb.home : join(sb.home, `.${k.slice(4, -5).toLowerCase()}`));
});
afterEach(async () => {
  await stopSandboxProcesses(sb.home);
  vi.unstubAllEnvs();
  sb.cleanup();
});

describe.skipIf(reason)("a background server's browser opened again", () => {
  it("keeps the exit after its browser closed, reported or not", async () => {
    const config = await upstream().tools.resolveCLIConfigForMCP(
      { browser: "chrome", userDataDir: join(sb.home, "profile"), headless: true, outputDir: join(sb.home, "output") },
      {},
    );
    const real = createEngine(config);
    const kinds: (LaunchKind | undefined)[] = [];
    const pinned: (string | undefined)[] = [];
    const launched: LaunchedBrowser[] = [];
    // Reported open until the test says otherwise, as a browser the idle limit or a crash closed
    // a moment before Playwright reports it. Each launch gets its own profile, so a browser the
    // test left running does not hold the next one's.
    const reportedOpen: boolean[] = [];
    const engine: Engine = {
      id: real.id,
      async launch(request) {
        kinds.push(request.launchKind);
        pinned.push(request.exitPlan?.pinned);
        request.exitPlan?.chosen?.("office");
        const browser = request.config.browser;
        const browserConfig = { ...browser, userDataDir: join(sb.home, `profile-${kinds.length}`) };
        const result = await real.launch({ ...request, config: { ...request.config, browser: browserConfig } });
        const index = launched.push(result) - 1;
        reportedOpen[index] = true;
        return { ...result, isOpen: () => reportedOpen[index] === true && result.isOpen() };
      },
    };
    const shared = shareHost(createHost({ config, cliOptions: {}, turnoTools: TURNO_TOOLS, engine }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await shared.connect(serverSide);
    const client = new Client({ name: "an-agent", version: "0.0.0" });
    await client.connect(clientSide);
    const navigate = async () => {
      const result = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
      expect(result.isError).not.toBe(true);
    };
    try {
      await navigate();
      expect(kinds).toEqual(["start"]);
      // Closed before Playwright reported it: the next call finds it not open and opens another.
      reportedOpen[0] = false;
      await navigate();
      expect(launched).toHaveLength(2);
      // Closed and reported.
      const second = launched[1];
      if (!second) throw new Error("the second browser did not launch");
      await second.close();
      await navigate();
      expect(kinds).toEqual(["start", "server", "server"]);
      expect(pinned).toEqual([undefined, "office", "office"]);
    } finally {
      await client.close().catch(() => {});
      await shared.dispose();
      for (const browser of launched) await browser.close().catch(() => {});
    }
  }, 90_000);
});
