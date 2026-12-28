import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import type { Browser, BrowserContext } from "patchright-core";
import { browserPaths } from "turno-core/paths";
import type { Engine } from "./engine.js";
import { IdleTimer, idleMs } from "./idle-timer.js";
import { acquireRuntimeLock } from "./runtime-lock.js";
import { chromeEnv } from "./settings.js";
import { type McpConfig, upstream } from "./upstream.js";

const require = createRequire(import.meta.url);

/** The first WebKit tool set. Internal tool calls still use the same engine refusal. */
const WEBKIT_TOOLS = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_read",
  "browser_take_screenshot",
  "browser_close",
]);

export function webkitRefusal(tool: string): string | undefined {
  return WEBKIT_TOOLS.has(tool) ? undefined : `The WebKit engine does not support ${tool}.`;
}

export function webkitOptIn(env: NodeJS.ProcessEnv): boolean {
  return env.TURNO_BROWSER_WEBKIT === "on";
}

export const WEBKIT_PROFILE = "The WebKit engine cannot use a persistent profile. Use --isolated for an identity.";
export const WEBKIT_ATTACH = "The WebKit engine does not support attach.";
export const WEBKIT_LIVE = "The WebKit engine does not support live view or teach.";
export const WEBKIT_PANEL = "The WebKit engine does not support the side panel.";

function cacheDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CACHE_HOME || join(browserPaths(env).home, ".cache"), "turno", "webkit");
}

export function webkitInstallHint(): string {
  return `Install playwright-core@${upstream().version} in the WebKit user cache, then run its CLI with install webkit.`;
}

function driverDir(env: NodeJS.ProcessEnv): string {
  const dir = env.TURNO_PLAYWRIGHT_CORE?.trim() || join(cacheDir(env), "node_modules", "playwright-core");
  let manifest: { name?: string; version?: string };
  try {
    if (!isAbsolute(dir)) throw new Error("relative path");
    manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    throw new Error(`WebKit needs external playwright-core. ${webkitInstallHint()}`);
  }
  const version = upstream().version;
  if (manifest.name !== "playwright-core" || manifest.version !== version)
    throw new Error(`WebKit needs playwright-core@${version}. ${webkitInstallHint()}`);
  return dir;
}

// The pinned driver owns its executable layout and validates its platform requirements. Resolve
// in a child so the caller's browser cache and environment are used without changing process.env.
function executable(dir: string, env: NodeJS.ProcessEnv, checkLibraries: boolean): string {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs");
       const { registry } = require(process.argv[1]).registry;
       const browser = registry.findExecutable("webkit");
       const path = browser.executablePath();
       (async () => {
         if (!path || !fs.existsSync(path)) throw new Error("the browser binary is missing");
         if (process.argv[2] === "check") await browser._validateHostRequirements("javascript");
         console.log(path);
       })().catch((error) => { console.error(error.message.trim()); process.exitCode = 1; });`,
      join(dir, "lib", "coreBundle.js"),
      checkLibraries ? "check" : "locate",
    ],
    { encoding: "utf8", env: chromeEnv(env), timeout: 10_000, windowsHide: true },
  );
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  const detail = result.stderr
    ?.trim()
    .split("\n")
    .filter((line) => line.trim().match(/[a-zA-Z]/))
    .slice(0, 12)
    .join("\n");
  throw new Error(detail || result.error?.message || "the browser could not be found");
}

export function webkitDoctor(env: NodeJS.ProcessEnv): string | undefined {
  try {
    executable(driverDir(env), env, true);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

export function createWebKitEngine(): Engine {
  return {
    id: "webkit",
    refuse: webkitRefusal,
    async launch({ config, identity }) {
      if (config.browser.userDataDir !== undefined || (identity && !config.browser.isolated))
        throw new Error(WEBKIT_PROFILE);
      if (config.browser.cdpEndpoint || config.browser.remoteEndpoint || config.extension)
        throw new Error(WEBKIT_ATTACH);
      if (config.browser.contextOptions?.storageState !== undefined)
        throw new Error("The WebKit engine does not load saved browser state.");
      const env = identity?.env ?? process.env;
      const dir = driverDir(env);
      const path = executable(dir, env, false);
      const { webkit } = require(dir) as {
        webkit: { launch(options: McpConfig["browser"]["launchOptions"]): Promise<Browser> };
      };
      const lock = identity && acquireRuntimeLock(identity.id, env, { holder: "mcp" });
      let browser: Browser | undefined;
      let context: BrowserContext;
      try {
        browser = await webkit.launch({
          executablePath: path,
          headless: config.browser.launchOptions.headless,
          env: chromeEnv(env),
          handleSIGINT: false,
          handleSIGTERM: false,
        });
        context = await browser.newContext(config.browser.contextOptions);
      } catch (error) {
        await browser?.close().catch(() => {});
        lock?.release();
        throw error;
      }
      const opened = browser;
      const hooks = upstream().core.utils.gracefullyCloseSet;
      const end = () => {
        hooks.delete(close);
        idleTimer?.dispose();
        lock?.release();
      };
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= opened.close().finally(end));
      const ms = idleMs(config);
      const idleTimer = ms ? new IdleTimer(ms, () => void close().catch(() => {})) : undefined;
      opened.once("disconnected", end);
      hooks.add(close);
      return {
        engine: "webkit",
        context,
        isOpen: () => !closing && opened.isConnected(),
        ...(idleTimer ? { idleTimer } : {}),
        close,
      };
    },
  };
}
