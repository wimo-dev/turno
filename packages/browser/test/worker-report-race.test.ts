import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEngine } from "../src/engine.js";
import { createHost, shareHost } from "../src/host.js";
import { TURNO_TOOLS } from "../src/tools.js";
import { upstream } from "../src/upstream.js";
import { isWorkerReportRace } from "../src/worker-report-race.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox, stubHomeEnv } from "./helpers/sandbox.js";

/**
 * Patchright's failed report of a service worker (as when a browser closes while one of Chrome's
 * own extension workers starts) is raised with none of our calls on the stack, as CI saw it. The
 * server drops that one rejection and no other: it neither turns a session's next result into an
 * error nor ends a process whose last session is gone, and any other rejection goes to Node.
 */

/** The rejection as patchright raises it: its message and the frames of its path. */
const RACE_STACK = `Error: Assertion error
    at assert (patchright-core/lib/coreBundle.js:967:11)
    at DispatcherConnection.registerDispatcher (patchright-core/lib/coreBundle.js:28513:9)
    at new Dispatcher (patchright-core/lib/coreBundle.js:28351:25)
    at new _WorkerDispatcher (patchright-core/lib/coreBundle.js:58738:9)
    at CRBrowserContext.<anonymous> (patchright-core/lib/coreBundle.js:59077:79)
    at CRBrowserContext.emit (node:events:519:28)
    at reportServiceWorker (patchright-core/lib/coreBundle.js:42944:21)
    at patchright-core/lib/coreBundle.js:42949:18`;

function raceError(): Error {
  return Object.assign(new Error("Assertion error"), { stack: RACE_STACK });
}

describe("patchright's failed report of a service worker", () => {
  it("is told apart from any other assert or error", () => {
    expect(isWorkerReportRace(raceError())).toBe(true);
    // As Vitest hands it over: a plain object with the message and the stack.
    expect(isWorkerReportRace({ message: "Assertion error", stack: RACE_STACK })).toBe(true);
    expect(isWorkerReportRace(Object.assign(new Error("Assertion error"), { stack: "at assert (x.js:1:1)" }))).toBe(
      false,
    );
    expect(isWorkerReportRace(Object.assign(new Error("Duplicate target"), { stack: RACE_STACK }))).toBe(false);
    // Each of the two frames is needed: the real stack with one of them taken out is not the race.
    const without = (frame: string) =>
      Object.assign(new Error("Assertion error"), {
        stack: RACE_STACK.split("\n")
          .filter((line) => !line.includes(frame))
          .join("\n"),
      });
    expect(isWorkerReportRace(without("reportServiceWorker"))).toBe(false);
    expect(isWorkerReportRace(without("registerDispatcher"))).toBe(false);
    expect(isWorkerReportRace("Assertion error")).toBe(false);
    expect(isWorkerReportRace(undefined)).toBe(false);
  });

  // A process of its own each: Node's default for a rejection nobody handles is what is measured.
  const relay = pathToFileURL(fileURLToPath(new URL("../dist/rejection-relay.js", import.meta.url))).href;
  const run = (how: string, flags: string[] = []) => {
    const code = `import { relayRejections } from ${JSON.stringify(relay)};
      const seen = [];
      const app = [];
      const caught = [];
      const turn = () => new Promise((resolve) => setImmediate(resolve));
      // As upstream's Context does: its own listener on the process, taken off in dispose.
      const open = () => {
        const context = { _onUnhandledRejection: (reason) => seen.push(reason.message), dispose: async () => {} };
        process.on("unhandledRejection", context._onUnhandledRejection);
        relayRejections(context);
        return context;
      };
      const context = open();
      const race = Object.assign(new Error("Assertion error"), { stack: ${JSON.stringify(RACE_STACK)} });
      const how = process.argv[1];
      if (how !== "live") await context.dispose();
      // An embedding app's own listener, put on after the last session is gone.
      if (how === "guarded") process.on("unhandledRejection", (reason) => app.push(reason.message));
      // An app that keeps running on an uncaught exception, so the relay's hand back is survived.
      if (how === "again") process.on("uncaughtException", (error) => caught.push(error.message));
      Promise.reject(["other", "guarded", "again"].includes(how) ? new Error("boom") : race);
      if (how === "live") Promise.reject(new Error("boom"));
      await turn();
      if (how === "again") {
        // The relay came off with the hand back: a new session puts it on again.
        await open().dispose();
        Promise.reject(race);
        await turn();
      }
      console.log(JSON.stringify({ seen, app, caught }));`;
    return spawnSync(process.execPath, [...flags, "--input-type=module", "-e", code, how], { encoding: "utf8" });
  };

  it("does not end a process whose last session is gone, and any other rejection still does", () => {
    const race = run("race");
    expect(race.status, race.stderr).toBe(0);
    expect(race.stderr).toContain("dropped patchright's Assertion error in reportServiceWorker");
    const other = run("other");
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("boom");
  });

  it("leaves any other rejection to Node's own mode, or to another listener, once no session is left", () => {
    // With --unhandled-rejections=warn, Node alone prints a warning and keeps running.
    // With --unhandled-rejections=warn, Node alone prints one warning and keeps running.
    const warn = run("other", ["--unhandled-rejections=warn"]);
    expect(warn.status, warn.stderr).toBe(0);
    expect(warn.stderr.match(/UnhandledPromiseRejectionWarning: Error: boom/g), warn.stderr).toHaveLength(1);
    // A listener of the app's own handles it, once: nothing is printed and the process runs on.
    const guarded = run("guarded");
    expect(guarded.status, guarded.stderr).toBe(0);
    expect(guarded.stderr).not.toContain("boom");
    expect(JSON.parse(guarded.stdout.trim()).app).toEqual(["boom"]);
  });

  it("is on again for the next session after it gave a rejection back to Node", () => {
    const again = run("again");
    expect(again.status, again.stderr).toBe(0);
    // The hand back reached the app's uncaughtException listener once; the race after it did not.
    expect(JSON.parse(again.stdout.trim()).caught).toEqual(["boom"]);
    expect(again.stderr).toContain("dropped patchright's Assertion error in reportServiceWorker");
  });

  it("reaches no session, where every other rejection still does", () => {
    const live = run("live");
    expect(live.status, live.stderr).toBe(0);
    expect(JSON.parse(live.stdout.trim()).seen).toEqual(["boom"]);
  });
});

const reason = chromeUnavailable();

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  stubHomeEnv(sb);
});
afterEach(async () => {
  await stopSandboxProcesses(sb.home);
  vi.unstubAllEnvs();
  sb.cleanup();
});

describe.skipIf(reason)("a session's next result after the race", () => {
  it("is the tool's own result, not an error", async () => {
    const config = await upstream().tools.resolveCLIConfigForMCP(
      { browser: "chrome", userDataDir: join(sb.home, "profile"), headless: true, outputDir: join(sb.home, "output") },
      {},
    );
    const shared = shareHost(
      createHost({ config, cliOptions: {}, turnoTools: TURNO_TOOLS, engine: createEngine(config) }),
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await shared.connect(serverSide);
    const client = new Client({ name: "an-agent", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      const first = await client.callTool({ name: "browser_navigate", arguments: { url: "about:blank" } });
      expect(first.isError).not.toBe(true);
      Promise.reject(raceError());
      // Node hands an unhandled rejection to its listeners once the microtasks run out.
      await new Promise((resolve) => setImmediate(resolve));
      const next = await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
      const text = JSON.stringify(next.content);
      expect(next.isError, text).not.toBe(true);
      expect(text).not.toContain("Assertion error");
    } finally {
      await client.close().catch(() => {});
      await shared.dispose();
    }
  }, 90_000);
});
