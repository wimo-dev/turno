import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { addIdentity } from "../src/identities.js";
import { liveLink, liveStatus } from "../src/live-client.js";
import { SESSION_ENDED_METHOD, SESSION_META_KEY } from "../src/session.js";
import { writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The devtools start tools next to browser_login and browser_request_human on a real Google
 * Chrome, through the server dist/: refused while the sign-in page keeps its filled fields or a
 * person step is open, allowed once another document loads. Calls sent together are held at
 * fixed points in the server (`helpers/hold-points.mjs`) to order them.
 */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const holdPoints = new URL("./helpers/hold-points.mjs", import.meta.url).href;
const reason = chromeUnavailable();
const PAGES: Record<string, string> = {
  // A sign-in that stays on the same document and keeps its fields after submit.
  "/login": `<form onsubmit="event.preventDefault(); document.title = 'sent'"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
  "/next": "<p>next</p>",
};
const HELD =
  /^error: ### Error\nbrowser_start_(tracing|video) cannot start while a page holds values browser_login filled/;
const STEP_OPEN =
  /^error: [\s\S]*### Error\nbrowser_start_tracing cannot start while a person step \(browser_request_human\) is open: start a trace once it has ended$/;
const LOGIN_OFF = /^error: .*browser_login is off while you record a trace with the devtools capability/s;

async function until<T>(get: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function start(
  o: {
    sharing?: "session" | "tabs";
    holds?: string[];
    timeout?: string;
    idle?: boolean;
    customDir?: boolean;
    live?: boolean;
  } = {},
) {
  const sb = sandbox();
  fakeSecretStore(sb);
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html" }).end(PAGES[path] ?? "ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  addIdentity("dh", sb.env);
  if (o.idle) writeIdentitySettings("dh", { tabLocks: { release: "0" } }, sb.env);
  const entry = { urls: [`${base}/login`], username: "fixture-user@example.com", password: "fixture-pass-1234" };
  await vaultAdd("dh", "local", entry, { env: sb.env });
  vaultSetSubmit("dh", "confirm", { env: sb.env });
  const flags = [...(o.sharing ? ["--sharing", o.sharing] : []), ...(o.live ? ["--live"] : [])];
  if (o.customDir) {
    const browser = { launchOptions: { tracesDir: join(sb.home, "custom-traces") } };
    flags.push("--config", sb.write("config.json", JSON.stringify({ browser })));
  }
  const args = [...(o.holds ? ["--import", holdPoints] : []), bin, "--identity", "dh", "--headless", ...flags];
  const env = {
    ...(sb.env as Record<string, string>),
    ...(o.timeout ? { TURNO_BROWSER_CALL_TIMEOUT: o.timeout } : {}),
    ...(o.holds ? { TURNO_TEST_HOLDS: sb.home, TURNO_TEST_HOLD_POINTS: o.holds.join(",") } : {}),
  };
  const client = new Client({ name: "devtools-held-chrome", version: "0.0.0" });
  onTestFinished(async () => {
    for (const point of o.holds ?? []) writeFileSync(join(sb.home, `${point}.go`), "");
    await client.close();
    await stopSandboxProcesses(sb.home);
    await new Promise((resolve) => server.close(resolve));
    sb.cleanup();
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env, cwd: sb.home }));
  const call = async (name: string, a: Record<string, unknown> = {}, session?: string) => {
    const _meta = session ? { [SESSION_META_KEY]: session } : undefined;
    const res = await client.callTool({ name, arguments: a, _meta }, undefined, { timeout: 120_000 });
    const text = `${res.isError ? "error: " : ""}${(res.content as { text?: string }[]).map((c) => c.text ?? "").join("\n")}`;
    expect(text, "a vault value in a tool result").not.toMatch(/fixture-pass-1234/);
    return text;
  };
  /** Waits until the server holds a call at `point`; `go` lets it on. */
  const reached = async (point: string) =>
    expect(
      await until(
        () => existsSync(join(sb.home, point)),
        (v) => v,
      ),
    ).toBe(true);
  const go = (point: string) => writeFileSync(join(sb.home, `${point}.go`), "");
  const end = (session: string) => client.notification({ method: SESSION_ENDED_METHOD, params: { session } } as never);
  return { sb, base, call, reached, go, end };
}

/** Opens the live view as the person does (a headless Chrome opens a person step only while it is open). */
async function openView(sb: Sandbox): Promise<{ resume(): Promise<void> }> {
  const link = new URL(await liveLink("dh", sb.env));
  const port = Number(link.port);
  const cookie = await new Promise<string>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: `/${link.search}`, headers: { host: link.host } }, (res) => {
      res.resume();
      resolve(String(res.headers["set-cookie"]).split(";")[0]!);
    })
      .on("error", reject)
      .end();
  });
  const stream = request({ host: "127.0.0.1", port, path: "/events", headers: { host: `127.0.0.1:${port}`, cookie } });
  stream.on("response", (res) => res.resume());
  stream.on("error", () => {});
  stream.end();
  onTestFinished(() => {
    stream.destroy();
  });
  await until(
    () => liveStatus("dh", sb.env),
    (s) => (s?.viewers ?? 0) > 0,
  );
  const headers = {
    host: `127.0.0.1:${port}`,
    cookie,
    origin: `http://127.0.0.1:${port}`,
    "x-turno-live": "1",
    "content-type": "application/json",
  };
  return {
    resume: () =>
      new Promise<void>((resolve, reject) => {
        request({ host: "127.0.0.1", port, method: "POST", path: "/resume", headers }, (res) => {
          res.resume();
          res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`resume: ${res.statusCode}`))));
        })
          .on("error", reject)
          .end("{}");
      }),
  };
}

describe.skipIf(reason !== undefined)(reason ? `devtools held (skipped: ${reason})` : "devtools held", () => {
  const a = "aaaaaaaa-1111-4111-8111-111111111111";
  const b = "bbbbbbbb-2222-4222-8222-222222222222";

  it.each(["failed-trace-stop", "failed-dispose", "unreadable trace", "custom trace directory"])(
    "allows the next trace and login with %s",
    async (scenario) => {
      const customDir = scenario === "custom trace directory";
      const { base, call, end, sb } = await start({ sharing: "tabs", holds: [scenario], customDir });
      expect(await call("browser_navigate", { url: `${base}/login` }, a)).not.toMatch(/^error/);
      expect(await call("browser_start_tracing", {}, a)).not.toMatch(/^error/);
      expect(await call("browser_navigate", { url: `${base}/next` }, a)).not.toMatch(/^error/);
      const dir = join(sb.home, customDir ? "custom-traces" : ".playwright-mcp/traces");
      const trace = join(dir, readdirSync(dir).find((file) => file.endsWith(".trace"))!);
      if (customDir) appendFileSync(trace, JSON.stringify({ value: "fixture-pass-1234" }));
      if (scenario === "unreadable trace") {
        rmSync(trace);
        mkdirSync(trace);
      }
      await end(a);
      await call("browser_tabs", { action: "list" }, a);
      if (customDir) expect(existsSync(trace)).toBe(false);
      expect(await call("browser_navigate", { url: `${base}/login` }, b)).not.toMatch(/^error/);
      expect(await call("browser_start_tracing", {}, b)).not.toMatch(/^error/);
      expect(await call("browser_stop_tracing", {}, b)).not.toMatch(/^error/);
      expect(await call("browser_login", { site: "local" }, b)).toContain("Filled the username");
    },
    180_000,
  );

  for (const idle of [false, true]) {
    it.each(["video", "tracing", "recording"])(
      `allows login when the session running %s ${idle ? "goes idle" : "ends"}`,
      async (kind) => {
        const { base, call, end, sb } = await start({ sharing: "tabs", idle });
        expect(await call("browser_navigate", { url: `${base}/login` }, a)).not.toMatch(/^error/);
        expect(await call(`browser_start_${kind}`, {}, a)).not.toMatch(/^error/);
        if (!idle) {
          await end(a);
          // A call from the same session waits for its end to finish.
          expect(await call("browser_tabs", { action: "list" }, a)).not.toMatch(/^error/);
        }
        expect(await call("browser_navigate", { url: `${base}/login` }, b)).not.toMatch(/^error/);
        const sizes = () =>
          readdirSync(sb.home, { recursive: true, encoding: "utf8" })
            .filter((file) => /\.(trace|network)$/.test(file))
            .map((file) => [file, statSync(join(sb.home, file)).size]);
        if (kind === "tracing") {
          expect(await call("browser_start_tracing", {}, b)).not.toMatch(/^error/);
          expect(await call("browser_stop_tracing", {}, b)).not.toMatch(/^error/);
        }
        const stopped = kind === "tracing" ? sizes() : [];
        if (kind === "tracing") expect(stopped.length).toBeGreaterThan(0);
        expect(await call("browser_login", { site: "local" }, b)).toContain("Filled the username");
        if (kind === "tracing") expect(sizes()).toEqual(stopped);
      },
      180_000,
    );
  }

  it.each(["video", "tracing", "recording"])(
    "refuses a second session starting %s while the first records",
    async (kind) => {
      const { base, call } = await start({ sharing: "tabs" });
      for (const session of [a, b])
        expect(await call("browser_navigate", { url: `${base}/login` }, session)).not.toMatch(/^error/);
      expect(await call(`browser_start_${kind}`, {}, a)).not.toMatch(/^error/);
      expect(await call(`browser_start_${kind}`, {}, b)).toMatch(/^error: .*another session is recording/s);
      expect(await call(`browser_stop_${kind}`, {}, a)).not.toMatch(/^error/);
    },
    180_000,
  );

  // Only an empty video stop succeeds. Empty trace and action stops report errors.
  it.each([
    ["video", "No videos were recorded."],
    ["tracing", "Tracing is not started"],
    ["recording", "No recording in progress"],
  ])(
    "keeps login and person steps off when another tabs session stops %s",
    async (kind, inactive) => {
      const { base, call } = await start({ sharing: "tabs" });
      for (const session of [a, b])
        expect(await call("browser_navigate", { url: `${base}/login` }, session)).not.toMatch(/^error/);
      expect(await call(`browser_start_${kind}`, {}, a)).not.toMatch(/^error/);
      expect(await call(`browser_stop_${kind}`, {}, b)).toContain(inactive);
      expect(await call("browser_login", { site: "local" }, a)).toMatch(/browser_login is off while you record/);
      expect(await call("browser_request_human", { instruction: "Check the page", waitMs: 1000 }, a)).toMatch(
        /browser_request_human starts no step while you record/,
      );
      expect(await call(`browser_stop_${kind}`, {}, a)).not.toMatch(/^error/);
      expect(await call("browser_login", { site: "local" }, a)).not.toMatch(/^error/);
    },
    180_000,
  );

  it.each(["tracing", "recording"])(
    "refuses a stop during the start checks for %s",
    async (kind) => {
      const { base, call, reached, go } = await start({ holds: ["start-before-check"] });
      await call("browser_navigate", { url: `${base}/login` });
      const starting = call(`browser_start_${kind}`);
      await reached("start-before-check");
      const result = await call(`browser_stop_${kind}`);
      go("start-before-check");
      expect(await starting).not.toMatch(/^error/);
      expect(result).toContain(`browser_stop_${kind} cannot stop while browser_start_${kind} is still running`);
      expect(await call(`browser_stop_${kind}`)).not.toMatch(/^error/);
    },
    180_000,
  );

  it("refuses a start while a stop is on its way to the driver", async () => {
    const { base, call, reached, go } = await start({ sharing: "session", holds: ["stop-before-driver"] });
    await call("browser_navigate", { url: `${base}/login` });
    const stopping = call("browser_stop_tracing");
    await reached("stop-before-driver");
    const result = await call("browser_start_tracing");
    go("stop-before-driver");
    await stopping;
    expect(result).toContain("cannot start while browser_stop_tracing is still running");
    expect(await call("browser_start_tracing")).not.toMatch(/^error/);
    expect(await call("browser_stop_tracing")).not.toMatch(/^error/);
  }, 180_000);

  it("explains a stop refusal after the watchdog answered the start", async () => {
    const { base, call, reached, go } = await start({ holds: ["start-returned"], timeout: "5s" });
    await call("browser_navigate", { url: `${base}/login` });
    const starting = call("browser_start_tracing");
    await reached("start-returned");
    expect(await starting).toContain("did not finish within");
    const result = await call("browser_stop_tracing");
    go("start-returned");
    expect(result).toContain("browser_start_tracing was already answered but has not returned yet");
  }, 180_000);

  it.each([
    ["tracing", "Tracing is not started"],
    ["video", "No videos were recorded."],
    ["recording", "No recording in progress"],
  ])(
    "allows login after an overlapping start and stop for %s",
    async (kind, inactive) => {
      const { base, call, reached, go } = await start({ holds: ["start-returned"] });
      await call("browser_navigate", { url: `${base}/login` });
      const starting = call(`browser_start_${kind}`);
      await reached("start-returned");
      const stop = `browser_stop_${kind}`;
      const result = await call(stop);
      go("start-returned");
      expect(await starting).not.toMatch(/^error/);
      expect(result).toMatch(/^error:/);
      expect(result).toContain(`${stop} cannot stop while browser_start_${kind} is still running`);
      expect(await call(stop)).not.toMatch(/^error/);
      expect(await call("browser_login", { site: "local" })).not.toMatch(/^error/);
      expect(await call(stop)).toContain(inactive);
    },
    180_000,
  );

  // Shared tabs (the default) and a backend per session take two call paths in the server.
  it.each([{}, { sharing: "session" as const }])(
    "refuses browser_start_tracing and browser_start_video while browser_login holds the page (%o)",
    async (o) => {
      const { base, call } = await start(o);
      await call("browser_navigate", { url: `${base}/login` });
      expect(await call("browser_login", { site: "local" })).not.toMatch(/^error/);
      expect(await call("browser_start_tracing")).toMatch(HELD);
      expect(await call("browser_start_video")).toMatch(HELD);
      // Submitted, the page keeps its fields on the same document: still held.
      const button = /button "Sign in"[^\n]*\[ref=(\w+)\]/.exec(await call("browser_snapshot"))?.[1];
      expect(button).toBeDefined();
      expect(await call("browser_click", { element: "Sign in", target: button })).not.toMatch(/^error/);
      expect(await call("browser_start_tracing")).toMatch(HELD);
      expect(await call("browser_start_video")).toMatch(HELD);
      // Another document: the page is no longer held, so a trace starts and stops.
      await call("browser_navigate", { url: `${base}/next` });
      expect(await call("browser_start_tracing")).not.toMatch(/^error/);
      expect(await call("browser_stop_tracing")).not.toMatch(/^error/);
    },
    180_000,
  );

  it("refuses browser_login when a trace starts while browser_login reads the page", async () => {
    const { base, call, reached, go } = await start({ holds: ["login-before-mark"] });
    await call("browser_navigate", { url: `${base}/login` });
    const login = call("browser_login", { site: "local" });
    await reached("login-before-mark");
    // Nothing holds the page yet: the trace starts.
    expect(await call("browser_start_tracing")).not.toMatch(/^error/);
    go("login-before-mark");
    expect(await login).toMatch(LOGIN_OFF);
    expect(await call("browser_stop_tracing")).not.toMatch(/^error/);
  }, 180_000);

  it("refuses browser_login while a trace that passed its checks is starting", async () => {
    const { base, call, reached, go } = await start({ holds: ["start-after-check"] });
    await call("browser_navigate", { url: `${base}/login` });
    const trace = call("browser_start_tracing");
    await reached("start-after-check");
    expect(await call("browser_login", { site: "local" })).toMatch(LOGIN_OFF);
    go("start-after-check");
    expect(await trace).not.toMatch(/^error/);
    expect(await call("browser_stop_tracing")).not.toMatch(/^error/);
  }, 180_000);

  it("refuses a trace that reaches its checks while a person step is open, and a step while a trace runs", async () => {
    const { sb, base, call, reached, go } = await start({ holds: ["start-before-check"], live: true });
    const view = await openView(sb);
    await call("browser_navigate", { url: `${base}/next` });
    const trace = call("browser_start_tracing");
    await reached("start-before-check");
    // The step opens while the trace call is in flight, and waits for it.
    const step = call("browser_request_human", { instruction: "Look at the page", waitMs: 1_000 });
    await until(
      () => liveStatus("dh", sb.env),
      (s) => s?.paused?.by === "browser_request_human",
    );
    go("start-before-check");
    expect(await trace).toMatch(STEP_OPEN);
    expect(await step).toMatch(/Person step still open/);
    await view.resume();
    expect(await call("browser_request_human", { continue: true })).toMatch(/The step ended after/);
    // A trace that runs: no step starts until it stops.
    expect(await call("browser_start_tracing")).not.toMatch(/^error/);
    expect(await call("browser_request_human", { instruction: "Look at the page", waitMs: 1_000 })).toMatch(
      /^error: .*browser_request_human starts no step while you record a trace with the devtools capability: stop it first \(browser_stop_tracing\)/s,
    );
    expect(await call("browser_stop_tracing")).not.toMatch(/^error/);
  }, 180_000);
});
