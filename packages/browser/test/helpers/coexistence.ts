import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BrowserContext, Page } from "patchright-core";
import { expect, vi } from "vitest";
import { createEngine } from "../../src/engine.js";
import { resolveAttachEndpoint } from "../../src/engine-attach.js";
import { createHost, serve } from "../../src/host.js";
import { addIdentity } from "../../src/identities.js";
import { SESSION_META_KEY } from "../../src/session.js";
import { upstream } from "../../src/upstream.js";
import { chromeExecutable, spawnChrome, stopSandboxProcesses } from "./chrome.js";
import { sandbox } from "./sandbox.js";
import { type Display, startXvfb } from "./xvfb.js";

type Message = {
  method: string;
  sessionId?: string;
  params?: { targetId?: string; background?: boolean; windowState?: string; bounds?: { windowState?: string } };
};
type Wire = { _protocolLogger(direction: string, message: Message): void };
type Main = { _sessionId: string; send(method: string, args: object): Promise<unknown> };
type Internal = { _browser: { _connection: Wire; _crPages: Map<string, { _mainFrameSession: { _client: Main } }> } };

// Listen below both the page API and explicit protocol sessions. Keep only focus events.
function trace(context: BrowserContext) {
  const connection = (context as unknown as { _connection: { toImpl(c: BrowserContext): Internal } })._connection;
  const browser = connection.toImpl(context)._browser;
  const wire = browser._connection;
  const events = { activation: [] as string[], foreground: 0, minimized: false };
  const log = wire._protocolLogger.bind(wire);
  wire._protocolLogger = (direction, message) => {
    log(direction, message);
    if (direction !== "send") return;
    const { method, params, sessionId } = message;
    if (method === "Target.createTarget" && !params?.background) events.foreground++;
    if (method === "Browser.setWindowBounds" && params?.bounds?.windowState === "minimized") events.minimized = true;
    if (method === "Target.activateTarget") events.activation.push(params?.targetId ?? "unknown");
    if (method === "Page.bringToFront") {
      const page = [...browser._crPages].find(([, p]) => p._mainFrameSession._client._sessionId === sessionId);
      events.activation.push(page?.[0] ?? "unknown");
    }
  };
  return {
    events,
    async observe(page: Page) {
      const cdp = await context.newCDPSession(page);
      const {
        targetInfo: { targetId },
      } = await cdp.send("Target.getTargetInfo");
      // Disable synthetic visibility in the same session that enabled it.
      await browser._crPages
        .get(targetId)!
        ._mainFrameSession._client.send("Emulation.setFocusEmulationEnabled", { enabled: false });
      const window = () => cdp.send("Browser.getWindowForTarget", { targetId });
      const visible = async () =>
        (await cdp.send("Runtime.evaluate", { expression: "document.visibilityState" })).result.value;
      async function focus() {
        await page.bringToFront();
        await vi.waitFor(async () => expect(await visible()).toBe("visible"));
        events.activation.length = 0;
        events.foreground = 0;
        events.minimized = false;
      }
      async function state() {
        return {
          visible: await visible(),
          minimized: events.minimized || (await window()).bounds.windowState === "minimized",
          foreign: events.activation.filter((id) => id === targetId || id === "unknown"),
        };
      }
      return { focus, state, cdp, targetId, visible };
    },
  };
}

const first = "aaaaaaaa-1111-4111-8111-111111111111";
export const second = "bbbbbbbb-2222-4222-8222-222222222222";
export async function session(mode: "own" | "attach" | "shared", cleanup: (fn: () => Promise<void>) => void) {
  const sb = sandbox();
  const client = new Client({ name: "coexistence", version: "1" });
  const dir = join(sb.home, "profile");
  const attach = mode === "attach";
  let display: Display | undefined;
  let chrome: ReturnType<typeof spawnChrome> | undefined;
  cleanup(async () => {
    try {
      await client.close();
    } finally {
      try {
        chrome?.kill("SIGKILL");
        await stopSandboxProcesses(sb.home);
        sb.cleanup();
      } finally {
        display?.stop();
        vi.unstubAllEnvs();
      }
    }
  });
  display = await startXvfb();
  chrome = attach
    ? spawnChrome(chromeExecutable()!, dir, ["--remote-debugging-port=0", "data:text/html,<title>Person</title>"], {
        ...sb.env,
        DISPLAY: display.display,
      })
    : undefined;
  for (const [key, path] of Object.entries({
    DISPLAY: display.display,
    HOME: sb.home,
    XDG_CONFIG_HOME: join(sb.home, ".config"),
    XDG_CACHE_HOME: join(sb.home, ".cache"),
    XDG_DATA_HOME: join(sb.home, ".local/share"),
    XDG_STATE_HOME: join(sb.home, ".local/state"),
  }))
    vi.stubEnv(key, path);
  if (attach) await resolveAttachEndpoint({ kind: "dir", dir }, sb.env, process.platform, 20000);
  else addIdentity("work", sb.env);
  const config = await upstream().tools.resolveCLIConfigForMCP(
    { browser: "chrome", headless: false, userDataDir: dir, outputDir: join(sb.home, "out") },
    {},
  );
  config.browser.launchOptions.args = ["--disable-popup-blocking"];
  const engine = createEngine(config, attach ? { attach: dir } : {});
  const launch = engine.launch.bind(engine);
  let context!: BrowserContext;
  let record!: ReturnType<typeof trace>;
  engine.launch = async (req) => {
    const result = await launch(req);
    context = result.context;
    record = trace(context);
    return result;
  };
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await serve(
    createHost({
      config,
      cliOptions: {},
      engine,
      ...(!attach ? { identity: { id: "work", env: sb.env } } : {}),
      ...(mode === "shared" ? { tuning: { sharing: "tabs" }, tabLocks: { waitMs: 100 } } : {}),
    }),
    remote,
  );
  await client.connect(local);
  async function call(name: string, args: Record<string, unknown> = {}, id = first) {
    const result = await client.callTool({
      name,
      arguments: args,
      ...(mode === "shared" ? { _meta: { [SESSION_META_KEY]: id } } : {}),
    });
    const text = (result.content as { text?: string }[]).map((c) => c.text).join("\n");
    return { error: !!result.isError, text };
  }
  async function ok(name: string, args: Record<string, unknown> = {}, id = first) {
    const result = await call(name, args, id);
    expect(result.error, name + " " + result.text.slice(0, 250)).toBe(false);
    return result.text;
  }
  return {
    call,
    ok,
    get context() {
      return context;
    },
    get record() {
      return record;
    },
  };
}
