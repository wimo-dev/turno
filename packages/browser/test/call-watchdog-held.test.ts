import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHost, serve } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { Recording } from "../src/recordings.js";
import { SESSION_META_KEY } from "../src/session.js";
import { TabSharing } from "../src/sharing.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * What the call watchdog's answer names is what held the call when the limit came, even when it
 * moves on while the answer looks up the page. The host runs in process with shared tabs, so the
 * test can hold that lookup (`TabSharing.view`) and a step of the call, against a real Google
 * Chrome (headless).
 */

const reason = chromeUnavailable();
const SESSION = "aaaaaaaa-1111-4111-8111-111111111111";
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;

let sb: Sandbox;
let server: Server | undefined;
let answerLate: (() => void) | undefined;
const clients: Client[] = [];
beforeEach(() => {
  sb = sandbox();
  for (const k of ENV_KEYS) vi.stubEnv(k, k === "HOME" ? sb.home : join(sb.home, `.${k.slice(4, -5).toLowerCase()}`));
  sb.env.TURNO_BROWSER_CALL_TIMEOUT = "2s";
});
afterEach(async () => {
  vi.restoreAllMocks();
  answerLate?.();
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
  await stopSandboxProcesses(sb.home);
  vi.unstubAllEnvs();
  sb.cleanup();
});

/** A page whose button fetches /late, which answers once the test says so (`answerLate`). */
async function site(): Promise<string> {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/late") return void (answerLate = () => res.end("ok"));
    res.end(`<title>page</title><button id="go" onclick="fetch('/late')">Go</button>`);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

async function start(): Promise<(name: string, args: Record<string, unknown>) => Promise<string>> {
  const config = await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: join(sb.home, "profile"), headless: true, outputDir: join(sb.home, "output") },
    {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // With an identity, as the recording of the steps is on by default.
  addIdentity("site", sb.env);
  await serve(
    createHost({ config, cliOptions: {}, tuning: { sharing: "tabs" }, identity: { id: "site", env: sb.env } }),
    serverSide,
  );
  const client = new Client({ name: "held", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return async (name, args) => {
    const res = await client.callTool({ name, arguments: args, _meta: { [SESSION_META_KEY]: SESSION } });
    return ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  };
}

/**
 * From now on, holds the page lookup of the watchdog's answer (the one after the call's own, from
 * no step of it) for 300 ms, and runs `moved` as it starts: the call moves on meanwhile. With
 * `holdChecks`, the checks after the call never get their page.
 */
function holdAnswerLookup(moved: () => void, holdChecks = false): void {
  const own = TabSharing.prototype.view;
  let lookups = 0;
  vi.spyOn(TabSharing.prototype, "view").mockImplementation(async function (this: TabSharing, key: string) {
    const stack = new Error().stack ?? "";
    if (holdChecks && /afterCall/.test(stack)) await new Promise(() => {});
    // The call's own lookup as it starts, then the answer's: neither is awaited by a step.
    if (/currentPageOf/.test(stack) && !/afterCall|callUnwatched|callShared/.test(stack) && ++lookups === 2) {
      moved();
      await new Promise((r) => setTimeout(r, 300));
    }
    return await own.call(this, key);
  });
}

describe.skipIf(reason !== undefined)(
  reason ? `what the watchdog names (skipped: ${reason})` : "what the watchdog names",
  () => {
    it("names the step a call was held in, though the call goes on to its action while the answer is written", async () => {
      const call = await start();
      const url = await site();
      await call("browser_navigate", { url });
      // The click is held in the screenshot before it until the answer looks up the page.
      let release: () => void = () => {};
      const own = Recording.prototype.settledFor;
      vi.spyOn(Recording.prototype, "settledFor").mockImplementation(async function (this: Recording, ...a) {
        if (a[0] === "browser_click") await new Promise<void>((r) => (release = r));
        return await own.apply(this, a);
      });
      holdAnswerLookup(() => release());
      const text = await call("browser_click", { target: "#go", element: "Go" });
      expect(text).toContain("browser_click did not finish within 2 s");
      expect(text).toContain("Still pending: the screenshot of the last step.");
    }, 60_000);

    it("names the phase a call was in, though a step of it starts while the answer is written", async () => {
      const call = await start();
      const url = await site();
      await call("browser_navigate", { url });
      // The click waits after its action for /late; once it answers, the checks after the call
      // are held on their page lookup.
      holdAnswerLookup(() => answerLate?.(), true);
      const text = await call("browser_click", { target: "#go", element: "Go" });
      expect(text).toContain("browser_click did not finish within 2 s");
      expect(text).toContain(
        "Still pending: browser_click itself (in the wait after the action for the page to be done with it).",
      );
    }, 60_000);
  },
);
