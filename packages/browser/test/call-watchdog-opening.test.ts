import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchCall } from "../src/call-watchdog.js";
import type { LaunchedBrowser } from "../src/engine.js";
import { TabGovernor } from "../src/governor.js";
import { type Host, createHost, serve } from "../src/host.js";
import { addIdentity } from "../src/identities.js";
import { SESSION_META_KEY } from "../src/session.js";
import { TabSharing } from "../src/sharing.js";
import { upstream } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * A call's limit counts once the call has the page its action uses: the time it spends starting
 * the browser or opening its tab goes uncounted, up to 30 s. Each opening is delayed
 * beyond the call limit, and the call then navigates to a page that never answers: its request
 * reaches the server, and the call is answered one limit later.
 */

const reason = chromeUnavailable();
const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;
const SLOW_MS = 2_500;

let sb: Sandbox;
let server: Server | undefined;
let asked: string[] = [];
const clients: Client[] = [];
const hosts: Host[] = [];
beforeEach(() => {
  asked = [];
  sb = sandbox();
  for (const k of ENV_KEYS) vi.stubEnv(k, k === "HOME" ? sb.home : join(sb.home, `.${k.slice(4, -5).toLowerCase()}`));
  sb.env.TURNO_BROWSER_CALL_TIMEOUT = "2s";
});

// Every close runs, as the background server closes: the clients, the hosts, then the site
// server. A close that throws is reported once the rest are closed.
afterEach(async () => {
  vi.restoreAllMocks();
  const errors: unknown[] = [];
  const attempt = async (close: () => unknown) => {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  };
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const h of hosts.splice(0)) await attempt(() => h.close?.());
  const site = server;
  server = undefined;
  if (site)
    await attempt(async () => {
      site.closeAllConnections();
      await new Promise<void>((resolve, reject) => site.close((error) => (error ? reject(error) : resolve())));
    });
  await stopSandboxProcesses(sb.home);
  vi.unstubAllEnvs();
  sb.cleanup();
  if (errors.length) throw new AggregateError(errors, "closing the test's hosts or site server failed");
});

/** A site whose /hang never answers; every request it gets is noted in `asked`. */
async function site(): Promise<string> {
  server = createServer((req, res) => {
    asked.push(req.url ?? "");
    if (req.url === "/hang") return;
    res.setHeader("content-type", "text/html");
    res.end("<title>page</title><p>ok</p>");
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

type Backend = {
  host: { turno: Map<string, { handle: () => Promise<unknown> }> };
  defaults: (...args: unknown[]) => Promise<unknown>;
  browser: () => Promise<unknown>;
  slot: () => Promise<() => void>;
  launchWait: object;
  launched: LaunchedBrowser;
};
let backend: Backend;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Call = (
  name: string,
  args: Record<string, unknown>,
  session?: string,
) => Promise<{ text: string; ms: number; error: boolean }>;

/** A call that must succeed; on a failure the test prints what the call answered. */
function opened(res: { error: boolean; text: string }): void {
  expect(res.error, res.text).toBe(false);
}

/**
 * Opens the first browser of a case with the site's front page. Only this setup call gets a
 * 10 s limit: a cold Chrome on a slow runner can take more than 2 s to load it, and the case
 * measures the 2 s limit on the calls that follow, which get it back before they run.
 */
async function openFirstBrowser(call: Call, url: string): Promise<void> {
  const previous = sb.env.TURNO_BROWSER_CALL_TIMEOUT;
  sb.env.TURNO_BROWSER_CALL_TIMEOUT = "10s";
  try {
    opened(await call("browser_navigate", { url: `${url}/` }));
  } finally {
    sb.env.TURNO_BROWSER_CALL_TIMEOUT = previous;
  }
}

async function start(sharing: "tabs" | "session"): Promise<Call> {
  const config = await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", userDataDir: join(sb.home, "profile"), headless: true, outputDir: join(sb.home, "output") },
    {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  addIdentity("site", sb.env);
  const host = createHost({
    config,
    live: { live: false },
    cliOptions: {},
    tuning: { sharing },
    identity: { id: "site", env: sb.env },
  });
  hosts.push(host);
  const instance = await host.factory.create({ cwd: sb.home, clientName: "opening" });
  backend = instance as unknown as Backend;
  host.factory.create = async () => instance;
  await serve(host, serverSide);
  const client = new Client({ name: "opening", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return async (name, args, session = "aaaaaaaa-1111-4111-8111-111111111111") => {
    const began = Date.now();
    const res = await client.callTool({ name, arguments: args, _meta: { [SESSION_META_KEY]: session } });
    const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
    return { text, error: res.isError === true, ms: Date.now() - began };
  };
}

/** Delays the next call of `proto[method]` by the given interval, as a slow start does. */
let returnedAt = 0;
function slowNext<T extends object>(proto: T, method: keyof T & string, wait = SLOW_MS): void {
  const own = proto[method] as (...a: unknown[]) => Promise<unknown>;
  returnedAt = 0;
  let slow = true;
  vi.spyOn(proto, method as never).mockImplementation(async function (this: unknown, ...a: unknown[]) {
    const first = slow;
    if (slow) {
      slow = false;
      await new Promise((r) => setTimeout(r, wait));
    }
    const result = await own.apply(this, a);
    if (first) returnedAt = Date.now();
    return result;
  } as never);
}

/** The call to /hang ran (its request came) and was answered one limit after its slowed page. */
function hungAfterPage({ text, ms }: { text: string; ms: number }, seconds = 2, maxMs = 20_000): void {
  // The call's answer says where it was when the limit ended, if the request never came.
  expect(asked, text).toContain("/hang");
  expect(text).toContain(`did not finish within ${seconds} s`);
  expect(text).toContain("What it did in the browser stays done");
  expect(text).not.toContain("was not run");
  const elapsed = Date.now() - returnedAt;
  expect(elapsed).toBeGreaterThanOrEqual(seconds * 1000 - 200);
  expect(elapsed).toBeLessThan(seconds * 1000 + 4000);
  expect(ms).toBeLessThan(maxMs);
}

it.each(["browser_record", "browser_flows"])(
  "counts pending %s work from a cold start",
  async (name) => {
    const call = await start("tabs");
    const handle = vi.spyOn(backend.host.turno.get(name)!, "handle").mockImplementationOnce(async () => {
      await delay(4000);
      return { content: [] };
    });
    const result = await call(name, name === "browser_record" ? { action: "status" } : {});
    expect(handle).toHaveBeenCalledOnce();
    expect(result.text).toContain("did not finish within 2 s");
    expect(result.ms).toBeGreaterThanOrEqual(1800);
    expect(result.ms).toBeLessThan(2800);
  },
  10000,
);

it("expires at the blocked slot deadline after 100 ms of setup", async () => {
  vi.useFakeTimers();
  try {
    const start = Date.now();
    const decision = watchCall(
      new Promise<number>(() => {}),
      2000,
      () => false,
      () => Date.now() - start,
      undefined,
      undefined,
      undefined,
      (from, to) => ({ from, to, ms: 100, done: false }),
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(await decision).toBe(2100);
  } finally {
    vi.useRealTimers();
  }
});

it("counts both slot waits when a launch is retried in one call", async () => {
  const call = await start("session");
  const browser = backend.browser.bind(backend);
  vi.spyOn(backend, "browser").mockImplementationOnce(() => browser().catch(() => browser()));
  const slot = vi.spyOn(backend, "slot").mockImplementation(async () => {
    await delay(1500);
    throw new Error("slot unavailable");
  });
  const result = await call("browser_read", {});
  expect(slot).toHaveBeenCalledTimes(2);
  expect(result.text).toContain("was not run");
  expect(result.ms).toBeLessThan(2900);
  await Promise.allSettled(slot.mock.results.map((r) => r.value));
}, 10000);

it("counts the slot wait of a launch a second call joins", async () => {
  const call = await start("session");
  const slot = vi.spyOn(backend, "slot").mockImplementationOnce(async () => {
    await delay(4000);
    throw new Error("slot unavailable");
  });
  const first = call("browser_read", {});
  await delay(300);
  const second = await call("browser_read", {}, "bbbbbbbb-2222-4222-8222-222222222222");
  expect(slot).toHaveBeenCalledOnce();
  expect(second.text).toContain("was not run");
  expect(second.ms).toBeLessThan(3500);
  await first;
  await Promise.allSettled(slot.mock.results.map((r) => r.value));
}, 10000);

it.skipIf(reason)(
  "refuses an action whose deadline passed before the watchdog's timer could run",
  async () => {
    const call = await start("session");
    // The checks before the action hold the event loop past the call's deadline: the watchdog's
    // timer cannot run before the action's own check.
    vi.spyOn(backend as unknown as { refuseScript: () => Promise<undefined> }, "refuseScript").mockImplementationOnce(
      async () => {
        const until = Date.now() + 2600;
        while (Date.now() < until);
        return undefined;
      },
    );
    const handle = vi.spyOn(backend.host.turno.get("browser_read")!, "handle");
    const result = await call("browser_read", {});
    await delay(300);
    expect(handle).not.toHaveBeenCalled();
    expect(result.text).toContain("was not run");
  },
  60000,
);

it.skipIf(reason)(
  "counts a blocked slot and never starts the action after a late release",
  async () => {
    const call = await start("session");
    const defaults = backend.defaults.bind(backend);
    vi.spyOn(backend, "defaults").mockImplementationOnce(async (...args) => {
      await delay(100);
      return defaults(...args);
    });
    let waiting = 0;
    vi.spyOn(backend, "slot").mockImplementationOnce(async () => {
      waiting = Date.now();
      await delay(2400);
      return () => {};
    });
    const handle = vi.spyOn(backend.host.turno.get("browser_read")!, "handle");
    const result = await call("browser_read", {});
    const elapsed = Date.now() - waiting;
    await backend.browser();
    await delay(300);
    expect(handle).not.toHaveBeenCalled();
    expect(result.text).toContain("was not run");
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    // Only a ceiling for the 30 s class here: the exact deadline is pinned on a fake clock by
    // "refuses an action when the deadline passed before the timer could run" (call-watchdog.unit.test.ts).
    expect(elapsed).toBeLessThan(8_000);
  },
  60000,
);

describe.skipIf(reason)("the first call's limit leaves its opening out", () => {
  it("counts from the call's own tab: a slow first tab, then a page that never answers", async () => {
    const call = await start("tabs");
    const url = await site();
    slowNext(TabSharing.prototype, "before");
    hungAfterPage(await call("browser_navigate", { url: `${url}/hang` }));
  }, 60_000);

  it("counts from the browser's start in session mode", async () => {
    const call = await start("session");
    const url = await site();
    // Session mode counts tab setup after browser() returns. Give it time to send the
    // request, while keeping the opening alone longer than the whole limit.
    const seconds = 6;
    sb.env.TURNO_BROWSER_CALL_TIMEOUT = `${seconds}s`;
    slowNext(backend, "browser", seconds * 1000 + 500);
    // The whole call also holds a cold Chrome start: up to 11 s past the opening and the limit on
    // Windows runners, so its ceiling stays under the 30 s the opening may take uncounted.
    hungAfterPage(await call("browser_navigate", { url: `${url}/hang` }), seconds, 30_000);
  }, 60_000);

  it("counts from a second session's own tab in a browser already open", async () => {
    const call = await start("tabs");
    const url = await site();
    await openFirstBrowser(call, url);
    slowNext(TabSharing.prototype, "before");
    hungAfterPage(await call("browser_navigate", { url: `${url}/hang` }, "bbbbbbbb-2222-4222-8222-222222222222"));
  }, 60_000);

  it("counts from the new tab of a browser started again", async () => {
    const call = await start("tabs");
    const url = await site();
    await openFirstBrowser(call, url);
    const first = backend.launched;
    const slot = backend.launchWait;
    await first.close();
    expect(first.isOpen()).toBe(false);
    expect(first.context.browser()?.isConnected()).toBe(false);
    slowNext(TabSharing.prototype, "before");
    hungAfterPage(await call("browser_navigate", { url: `${url}/hang` }));
    expect(backend.launched).not.toBe(first);
    expect(backend.launchWait).not.toBe(slot);
  }, 60_000);

  it("counts a slow check after launch in session mode", async () => {
    const call = await start("session");
    const url = await site();
    slowNext(TabGovernor.prototype, "quiet");
    const result = await call("browser_navigate", { url: url + "/hang" });
    expect(result.text).toContain("was not run");
    await delay(1000);
    expect(asked).not.toContain("/hang");
  }, 60000);

  it("counts a pending read after the first tab opens", async () => {
    const call = await start("tabs");
    slowNext(TabSharing.prototype, "before");
    const read = vi.spyOn(backend.host.turno.get("browser_read")!, "handle").mockImplementationOnce(async () => {
      await delay(7000);
      return { content: [] };
    });
    const result = await call("browser_read", {});
    expect(read).toHaveBeenCalledOnce();
    expect(result.text).toContain("did not finish within 2 s");
    expect(Date.now() - returnedAt).toBeGreaterThanOrEqual(1800);
    expect(Date.now() - returnedAt).toBeLessThan(6000);
  }, 60000);

  it("runs a turno tool whose first tab is slow", async () => {
    const call = await start("tabs");
    slowNext(TabSharing.prototype, "before");
    const { text, error } = await call("browser_read", {});
    expect(error, text).toBe(false);
    expect(text).not.toContain("did not finish");
    expect(text).not.toContain("was not run");
  }, 60_000);
});
