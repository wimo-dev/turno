import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserPaths as paths } from "turno-core/paths";
import { splitArgs } from "./arg-separator.js";
import { DRIVER_PATCH_SETTINGS } from "./driver-patches/settings.js";
import { HUMANIZE_LEVELS, type HumanizeLevel } from "./humanize.js";
import { assertIdentityId, identityDir } from "./identities.js";
import type { EngineFlags } from "./engine.js";
import { WEBKIT_ATTACH, WEBKIT_LIVE, WEBKIT_PANEL, WEBKIT_PROFILE, webkitOptIn } from "./engine-webkit.js";
import type { LiveFlags } from "./live.js";
import {
  CURSOR_MODES,
  type CursorMode,
  MAX_LIVE_WAIT_MS,
  MIN_LIVE_WAIT_MS,
  RESOURCE_MODES,
  type ResourceMode,
  checkIdentitySettings,
} from "./settings.js";
import { parseAttachTarget } from "./engine-attach.js";
import { PRESENCE_LEVELS, type PresenceLevel } from "./presence.js";
import { type PrivateNetworkOptions, localTarget } from "./private-network.js";
import type { TuningFlags } from "./tuning.js";
import { parseDuration } from "./units.js";

/**
 * Turns `turno-browser-mcp [--identity <id>] [playwright-mcp flags]` into the argv for the
 * Patchright MCP program, adding turno's defaults that the user did not set:
 *
 * - `--browser chrome`: the installed Google Chrome, not a bundled Chromium. With an identity
 *   whose identity.json names another `browser`, the engine launches that one instead, unless
 *   the user gave `--browser` or `--executable-path` (`browserFromFlags`): a flag wins.
 * - `--user-data-dir <dir>`: the identity's persistent profile, or a fresh temporary one.
 *   Patchright recommends persistent contexts, and the upstream default (a profile shared by
 *   every server started in the same folder) is neither isolated nor per identity.
 *
 * - `--config <file>`: a generated Playwright MCP config whose `timeouts.idle` closes Chrome
 *   after `TURNO_BROWSER_IDLE` (default 15 minutes) without a tool call, headed included; the
 *   next call opens it again with the same profile. `--idle-timeout` and
 *   `PLAYWRIGHT_MCP_IDLE_TIMEOUT` still win, and a `--config` of the user's own replaces it.
 *
 * Headed mode and `viewport: null` are already the program's defaults for headed runs, so
 * nothing is added for them; no init scripts are ever added.
 *
 * The tab governor, background throttling, humanize, sharing, presence and cursor flags (`TUNING_FLAGS`) are turno's: they are
 * taken out here and win over identity.json. So are `--engine <chrome|lightpanda|camoufox>` and `--attach <target>` (`engine.ts`); with either and
 * no identity there is no Chrome profile to create. So are `--live` and `--live-wait <duration>` (`live.ts`), which need an identity.
 *
 * An identity holds saved logins, so serving it over HTTP (`--port`, `--host`) lets any local
 * process drive a signed-in browser without the stdio pipe or mcpd's token. That needs
 * `--allow-http-identity`, and even then the server binds to 127.0.0.1 and keeps the Host check.
 */

export interface BuiltArgv {
  /** Arguments for the MCP program (without node and script path). */
  args: string[];
  warnings?: string[];
  identity?: string;
  /** Profile dir passed to the program, when we chose it. */
  userDataDir?: string;
  /** Temporary dir to delete on exit (only for runs without an identity). */
  tempDir?: string;
  /** The Playwright MCP config to write before the program starts, when turno passes one. */
  config?: { path: string; data: PlaywrightMcpConfig };
  /** turno's own flags for the host, when any was given. */
  tuning?: TuningFlags;
  /** `--engine` and `--attach`, when given. */
  engineFlags?: EngineFlags;
  /** `--live` and `--live-wait`, when given. */
  live?: LiveFlags;
  /** `--nearest`, when given: candidates under a "not found" error (`nearest.ts`). */
  nearest?: "on" | "off";
  /** `--change-waits`, when given: a person step waits for changes (`step-wait.ts`). */
  changeWaits?: "on" | "off";
  /** `--strict-captures`, when given: no capture of a tab a secret went into (`capture-mask.ts`). */
  strictCaptures?: "on" | "off";
  /** `--capture-cover`, when given: whether screenshots cover secret fields (`capture-mask.ts`). */
  captureCover?: "on" | "off";
  blockPrivate?: PrivateNetworkOptions;
  fastActions?: "on" | "off";
  relay?: "on" | "off";
  /** `--virtual-display`: start an Xvfb of the server's own where there is no display (`virtual-display.ts`). */
  virtualDisplay?: boolean;
}

/** The keys of the Playwright MCP config file that turno sets (pinned by the contract test). */
export interface PlaywrightMcpConfig {
  timeouts: { idle: number };
}

/** How long Chrome stays open without a tool call, unless TURNO_BROWSER_IDLE says otherwise. */
export const DEFAULT_BROWSER_IDLE_MS = 15 * 60_000;

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** `"15m"`, `"90s"`, `"500ms"`, `"1h"` or `"0"` (never) in milliseconds. */
export function parseIdle(value: string): number {
  if (value.trim() === "0") return 0;
  const m = /^(\d+)(ms|s|m|h)$/.exec(value.trim());
  if (!m) throw new Error(`TURNO_BROWSER_IDLE must be a duration like "15m", "90s" or "0" (never), not "${value}"`);
  return Number(m[1]) * UNITS[m[2]!]!;
}

export interface BuildOptions {
  env?: NodeJS.ProcessEnv;
  /** Creates the temporary profile root. Injected by tests. */
  makeTempDir?: () => string;
}

/** Flags that point the program at a browser it does not launch itself. */
const EXTERNAL_BROWSER = ["--cdp-endpoint", "--endpoint", "--extension"];

/** Opt-in to serve an identity over HTTP; consumed here, never passed on. */
const ALLOW_HTTP_IDENTITY = "--allow-http-identity";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Value of `--flag v` or `--flag=v` (the last one wins, as in commander). */
export function flagValues(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag && args[i + 1] !== undefined) out.push(args[++i]!);
    else if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1));
  }
  return out;
}

function guardHttp(args: string[], identity: string | undefined, allowed: boolean): void {
  const http = ["--port", "--host"].filter((flag) => hasFlag(args, flag));
  if (allowed && identity === undefined) throw new Error(`${ALLOW_HTTP_IDENTITY} applies only with --identity`);
  if (identity === undefined || !http.length) return;
  if (!allowed) {
    throw new Error(
      `--identity with ${http.join(" and ")} would serve a signed-in browser over HTTP to any local process. ` +
        `Use stdio through mcpd, or pass ${ALLOW_HTTP_IDENTITY} to accept that (it binds to 127.0.0.1 only)`,
    );
  }
  const hosts = flagValues(args, "--host");
  const host = hosts[hosts.length - 1];
  if (host !== undefined && !LOOPBACK.has(host.toLowerCase())) {
    throw new Error(`--host with --identity needs a loopback address (127.0.0.1, localhost, ::1), got ${host}`);
  }
  if (flagValues(args, "--allowed-hosts").some((v) => v.split(",").some((h) => h.trim() === "*"))) {
    throw new Error("an identity is never served with --allowed-hosts '*' (the Host check stops DNS rebinding)");
  }
  if (host === undefined) {
    const at = args.findIndex((a) => a === "--port" || a.startsWith("--port="));
    args.splice(at + (args[at] === "--port" ? 2 : 1), 0, "--host", "127.0.0.1");
  }
}

function hasFlag(args: string[], flag: string): boolean {
  return args.some((a) => a === flag || a.startsWith(`${flag}=`));
}

/**
 * Whether a WebKit start with these server args is refused for a persistent profile
 * (`WEBKIT_PROFILE`): a `--user-data-dir`, or an identity without `--isolated`.
 */
export function webkitProfileRefused(args: readonly string[], env: NodeJS.ProcessEnv, identity: boolean): boolean {
  return (
    hasFlag([...args], "--user-data-dir") ||
    !!env.PLAYWRIGHT_MCP_USER_DATA_DIR ||
    (identity && !hasFlag([...args], "--isolated"))
  );
}

function hasAny(args: string[], flags: string[]): boolean {
  return flags.some((f) => hasFlag(args, f));
}

/** turno's flags for the tab governor and background throttling, with what each takes. */
export const TUNING_FLAGS = {
  "--max-tabs": "<n>",
  "--popups": "<close|keep>",
  "--park-after": "<duration>",
  "--close-after": "<duration>",
  "--background-throttling": "",
  "--humanize": "<auto|off|light|full|adaptive>",
  "--sharing": "<session|tabs>",
  "--presence": "<auto|visual|balanced|fast|off>",
  "--cursor": "<auto|on|off>",
  "--resources": "<normal|low|auto>",
} as const;

function tuningValue(flag: keyof typeof TUNING_FLAGS, value: string, out: TuningFlags): void {
  if (flag === "--max-tabs") {
    if (!/^\d+$/.test(value) || Number(value) > 100)
      throw new Error(`--max-tabs must be a whole number from 0 (no cap) to 100, not "${value}"`);
    out.maxTabs = Number(value);
  } else if (flag === "--humanize") {
    if (!(HUMANIZE_LEVELS as readonly string[]).includes(value))
      throw new Error(`--humanize must be ${HUMANIZE_LEVELS.join(", ")}, not "${value}"`);
    out.humanize = value as HumanizeLevel;
  } else if (flag === "--popups") {
    if (value !== "close" && value !== "keep") throw new Error(`--popups must be "close" or "keep", not "${value}"`);
    out.popups = value;
  } else if (flag === "--sharing") {
    if (value !== "session" && value !== "tabs")
      throw new Error(`--sharing must be "session" (one agent session at a time) or "tabs", not "${value}"`);
    out.sharing = value;
  } else if (flag === "--cursor") {
    if (!(CURSOR_MODES as readonly string[]).includes(value))
      throw new Error(
        `--cursor must be "auto" (while a window is shown or someone has the live view or panel open), "on" or "off", not "${value}"`,
      );
    out.cursor = value as CursorMode;
  } else if (flag === "--presence") {
    if (!(PRESENCE_LEVELS as readonly string[]).includes(value))
      throw new Error(`--presence must be ${PRESENCE_LEVELS.join(", ")}, not "${value}"`);
    out.presence = value as PresenceLevel;
  } else if (flag === "--resources") {
    if (!(RESOURCE_MODES as readonly string[]).includes(value))
      throw new Error(
        `--resources must be "normal", "low" (the low-resource preset) or "auto" (low under memory pressure), not "${value}"`,
      );
    out.resources = value as ResourceMode;
  } else {
    const ms = parseDuration(value);
    if (ms === undefined) throw new Error(`${flag} must be a duration like "5m", "90s" or "0" (off), not "${value}"`);
    if (flag === "--park-after") out.parkAfterMs = ms;
    else out.closeAfterMs = ms;
  }
}

/** Removes turno's tuning flags (`TUNING_FLAGS`) from args and returns their values. */
export function extractTuning(rawArgs: string[]): { tuning?: TuningFlags; rest: string[] } {
  const [args, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  const out: TuningFlags = {};
  let any = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a) as keyof typeof TUNING_FLAGS;
    if (!Object.hasOwn(TUNING_FLAGS, name)) {
      rest.push(a);
      continue;
    }
    any = true;
    if (name === "--background-throttling") {
      if (eq > 0) throw new Error("--background-throttling takes no value");
      out.backgroundThrottling = true;
      continue;
    }
    let value: string | undefined;
    if (eq > 0) value = a.slice(eq + 1);
    else {
      value = args[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value ${TUNING_FLAGS[name]}`);
      i++;
    }
    tuningValue(name, value, out);
  }
  rest.push(...suffix);
  return any ? { tuning: out, rest } : { rest };
}

/** The value of `--flag v` or `--flag=v` at `args[i]`, and how many items it took. */
function valueAt(args: string[], i: number, flag: string): { value: string; used: number } | undefined {
  const a = args[i]!;
  if (a.startsWith(`${flag}=`)) return { value: a.slice(flag.length + 1), used: 1 };
  if (a !== flag) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
  return { value: v, used: 2 };
}

/** Removes `--engine` and `--attach` from args and returns their values, checked. */
export function extractEngine(rawArgs: string[]): { engineFlags?: EngineFlags; rest: string[] } {
  const [args, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  const out: EngineFlags = {};
  for (let i = 0; i < args.length; i++) {
    const engine = valueAt(args, i, "--engine");
    const attach = engine ? undefined : valueAt(args, i, "--attach");
    if (engine) {
      if (
        engine.value !== "chrome" &&
        engine.value !== "lightpanda" &&
        engine.value !== "camoufox" &&
        engine.value !== "webkit"
      )
        throw new Error(
          `--engine must be "chrome", "lightpanda" (read mode), "camoufox" or "webkit", not "${engine.value}"`,
        );
      out.engine = engine.value;
      i += engine.used - 1;
    } else if (attach) {
      const target = parseAttachTarget(attach.value);
      if ("error" in target) throw new Error(target.error.replace(/^attach/, "--attach"));
      out.attach = attach.value.trim();
      i += attach.used - 1;
    } else rest.push(args[i]!);
  }
  if ((out.engine === "lightpanda" || out.engine === "camoufox") && out.attach !== undefined)
    throw new Error(`--attach and --engine ${out.engine} do not go together: pick one`);
  rest.push(...suffix);
  if (out.engine === "webkit" && out.attach !== undefined) throw new Error(WEBKIT_ATTACH);
  return out.engine !== undefined || out.attach !== undefined ? { engineFlags: out, rest } : { rest };
}

/** Removes `--live` and `--live-wait <duration>` from args and returns their values, checked. */
function extractLive(rawArgs: string[]): { live?: LiveFlags; rest: string[] } {
  const [args, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  const out: LiveFlags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--live") {
      out.live = true;
      continue;
    }
    if (a.startsWith("--live=")) throw new Error("--live takes no value");
    const wait = valueAt(args, i, "--live-wait");
    if (!wait) {
      rest.push(a);
      continue;
    }
    const ms = parseDuration(wait.value);
    if (ms === undefined || ms < MIN_LIVE_WAIT_MS || ms > MAX_LIVE_WAIT_MS)
      throw new Error(`--live-wait must be a duration from "5s" to "30m", like "2m", not "${wait.value}"`);
    out.waitMs = ms;
    i += wait.used - 1;
  }
  rest.push(...suffix);
  return out.live !== undefined || out.waitMs !== undefined ? { live: out, rest } : { rest };
}

/** Removes `<flag> <on|off>` from args and returns its last value, checked. */
function extractOnOff(rawArgs: string[], flag: string): { value?: "on" | "off"; rest: string[] } {
  const [args, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  let value: "on" | "off" | undefined;
  for (let i = 0; i < args.length; i++) {
    const given = valueAt(args, i, flag);
    if (!given) {
      rest.push(args[i]!);
      continue;
    }
    if (given.value !== "on" && given.value !== "off")
      throw new Error(`${flag} must be "on" or "off", not "${given.value}"`);
    value = given.value;
    i += given.used - 1;
  }
  rest.push(...suffix);
  return value ? { value, rest } : { rest };
}

export function extractVerifyFlows(args: string[]) {
  return extractOnOff(args, "--verify-flows");
}

export function extractProfilePermissions(args: string[]) {
  return extractOnOff(args, "--profile-permissions");
}

function extractPrivateNetwork(
  rawArgs: string[],
  env?: NodeJS.ProcessEnv,
): { blockPrivate?: PrivateNetworkOptions; rest: string[] } {
  const [args, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  const allowLocal: PrivateNetworkOptions["allowLocal"] = [];
  let enabled = env?.TURNO_BROWSER_BLOCK_PRIVATE === "on";
  for (let i = 0; i < args.length; i++) {
    const setting = valueAt(args, i, "--block-private");
    const target = valueAt(args, i, "--allow-local");
    if (setting) {
      if (setting.value !== "on" && setting.value !== "off") throw new Error("--block-private takes on or off");
      enabled = setting.value === "on";
      i += setting.used - 1;
    } else if (target) {
      allowLocal.push(localTarget(target.value));
      i += target.used - 1;
    } else rest.push(args[i]!);
  }
  return { rest: [...rest, ...suffix], ...(enabled ? { blockPrivate: { allowLocal } } : {}) };
}

/** Removes `--identity <id>` / `--identity=<id>` from args and returns the id. */
export function extractIdentity(rawArgs: string[]): { identity?: string; rest: string[] } {
  const [args, suffix] = splitArgs(rawArgs);
  const rest: string[] = [];
  let identity: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--identity") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error("--identity needs a value");
      identity = v;
      i++;
    } else if (a.startsWith("--identity=")) {
      identity = a.slice("--identity=".length);
    } else {
      rest.push(a);
    }
  }
  if (identity !== undefined) assertIdentityId(identity);
  rest.push(...suffix);
  return identity === undefined ? { rest } : { identity, rest };
}

/** turno's flag for a virtual display of the server's own (`virtual-display.ts`). */
const VIRTUAL_DISPLAY = "--virtual-display";

function defaultTempDir(): string {
  return mkdtempSync(join(tmpdir(), "turno-browser-"));
}

/** Args without the driver patches' `--<setting> <value>` / `--<setting>=<value>`. */
function withoutDriverSettings(rawArgs: string[]): string[] {
  const [args, suffix] = splitArgs(rawArgs);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const setting = DRIVER_PATCH_SETTINGS.find((s) => arg === s || arg.startsWith(`${s}=`));
    if (!setting) {
      out.push(arg);
      continue;
    }
    const value = arg === setting ? args[++i] : arg.slice(setting.length + 1);
    if (value !== "on" && value !== "off") throw new Error(`${setting} takes on or off`);
  }
  return [...out, ...suffix];
}

/**
 * The Playwright MCP flags among a server's arguments, turno's own taken out, with `--browser chrome`
 * added where `buildArgv` adds it: what the agent's config resolves from (`chrome-launch.ts`).
 */
export function playwrightFlags(rawArgs: string[]): string[] {
  // A bridge (`--connect`) runs no browser: the background server it starts does.
  const [options, suffix] = splitArgs(rawArgs);
  const own = hasFlag(options, "--connect") ? suffix : rawArgs;
  const afterTuning = extractTuning(extractIdentity(own).rest).rest;
  // Every option turno-browser-mcp takes out before the agent's parser runs (buildArgv, and the
  // driver patches' settings in bin/mcp.ts): one left in makes that parser refuse the arguments.
  const afterLive = extractLive(extractEngine(afterTuning).rest).rest;
  const afterOwn = [
    "--nearest",
    "--change-waits",
    "--strict-captures",
    "--capture-cover",
    "--fast-actions",
    "--relay",
  ].reduce((args, flag) => extractOnOff(args, flag).rest, afterLive);
  const afterVerification = extractVerifyFlows(afterOwn).rest;
  const afterPermissions = extractProfilePermissions(afterVerification).rest;
  const [rest] = splitArgs(withoutDriverSettings(extractPrivateNetwork(afterPermissions).rest));
  const turno = [ALLOW_HTTP_IDENTITY, VIRTUAL_DISPLAY, "--background", "--background-idle"];
  const args = rest.filter((a, i) => !turno.includes(a.split("=")[0]!) && rest[i - 1] !== "--background-idle");
  if (!hasAny(args, EXTERNAL_BROWSER) && !hasFlag(args, "--browser")) args.push("--browser", "chrome");
  return [...args, ...suffix];
}

export function buildArgv(rawArgs: string[], options: BuildOptions = {}): BuiltArgv {
  const env = options.env ?? process.env;
  const { identity, rest: afterIdentity } = extractIdentity(rawArgs);
  const { tuning, rest: afterTuning } = extractTuning(afterIdentity);
  const { engineFlags, rest: afterEngine } = extractEngine(afterTuning);
  const { live, rest: afterLive } = extractLive(afterEngine);
  const { value: nearest, rest: afterNearest } = extractOnOff(afterLive, "--nearest");
  const { value: changeWaits, rest: afterChangeWaits } = extractOnOff(afterNearest, "--change-waits");
  const { value: strictCaptures, rest: afterStrict } = extractOnOff(afterChangeWaits, "--strict-captures");
  const { value: captureCover, rest: afterCaptureCover } = extractOnOff(afterStrict, "--capture-cover");
  const { blockPrivate, rest: afterPrivateNetwork } = extractPrivateNetwork(afterCaptureCover, env);
  const { value: fastActions, rest: afterFastActions } = extractOnOff(afterPrivateNetwork, "--fast-actions");
  const { value: relay, rest } = extractOnOff(afterFastActions, "--relay");
  const settings = identity === undefined ? undefined : checkIdentitySettings(identity, env).settings;
  const webkit = engineFlags
    ? engineFlags.engine === "webkit"
    : settings?.engine === "webkit" || (settings?.engine === undefined && webkitOptIn(env));
  // The live view's control socket and live.json belong to the identity's state folder.
  if (webkit && (live || settings?.live?.enabled)) throw new Error(WEBKIT_LIVE);
  if (webkit && settings?.sidePanel === true) throw new Error(WEBKIT_PANEL);
  if (live && identity === undefined) throw new Error("--live and --live-wait apply only with --identity");
  const [flags, suffix] = splitArgs(rest);
  const allowHttp = flags.includes(ALLOW_HTTP_IDENTITY);
  if (flags.some((a) => a.startsWith(`${VIRTUAL_DISPLAY}=`))) throw new Error(`${VIRTUAL_DISPLAY} takes no value`);
  const virtualDisplay = flags.includes(VIRTUAL_DISPLAY);
  const args = flags.filter((a) => a !== ALLOW_HTTP_IDENTITY && a !== VIRTUAL_DISPLAY);
  guardHttp(args, identity, allowHttp);
  const external = hasAny(args, EXTERNAL_BROWSER);
  if (webkit) {
    if (settings?.attach || external || env.PLAYWRIGHT_MCP_CDP_ENDPOINT || env.PLAYWRIGHT_MCP_EXTENSION)
      throw new Error(WEBKIT_ATTACH);
    if (webkitProfileRefused(args, env, !!identity)) throw new Error(WEBKIT_PROFILE);
    if (hasFlag(args, "--browser") || hasFlag(args, "--executable-path"))
      throw new Error("The WebKit engine uses its own browser executable.");
    if (!hasFlag(args, "--isolated")) args.push("--isolated");
    args.push("--browser", "webkit");
  }
  const out: BuiltArgv = {
    args,
    ...(tuning ? { tuning } : {}),
    ...(webkit ? { engineFlags: { engine: "webkit" } } : engineFlags ? { engineFlags } : {}),
    ...(live ? { live } : {}),
    ...(nearest ? { nearest } : {}),
    ...(changeWaits ? { changeWaits } : {}),
    ...(strictCaptures ? { strictCaptures } : {}),
    ...(captureCover ? { captureCover } : {}),
    ...(blockPrivate ? { blockPrivate } : {}),
    ...(fastActions ? { fastActions } : {}),
    ...(relay ? { relay } : {}),
    ...(virtualDisplay ? { virtualDisplay } : {}),
  };
  const otherEngine =
    engineFlags?.engine === "lightpanda" || engineFlags?.engine === "camoufox" || engineFlags?.attach !== undefined;
  if (identity !== undefined) {
    const clash = ["--user-data-dir", ...(webkit ? [] : ["--isolated"]), ...EXTERNAL_BROWSER].find((f) =>
      hasFlag(args, f),
    );
    if (clash === "--isolated")
      throw new Error(
        "--identity cannot be combined with --isolated: an identity keeps its cookies and profile between sessions. Leave out --identity for a session that keeps nothing",
      );
    if (clash) throw new Error(`--identity cannot be combined with ${clash}`);
    out.identity = identity;
  }
  // Read mode without an identity starts a fresh Lightpanda with no cookie jar for every session,
  // so it keeps nothing already: `--isolated` asks for what it does and is taken out.
  if (engineFlags?.engine === "lightpanda" && identity === undefined && hasFlag(args, "--isolated")) {
    for (let i = args.length - 1; i >= 0; i--) if (hasFlag([args[i]!], "--isolated")) args.splice(i, 1);
    out.warnings = ["--isolated has no effect with --engine lightpanda: each session already starts fresh."];
  }
  if (otherEngine) {
    const clash = ["--isolated", "--user-data-dir", ...EXTERNAL_BROWSER].find((f) => hasFlag(args, f));
    if (clash)
      throw new Error(
        `${engineFlags?.attach !== undefined ? "--attach" : `--engine ${engineFlags?.engine}`} cannot be combined with ${clash}`,
      );
  }

  // A browser of the user's own wins over identity.json `browser` (`engine.ts`).
  if (hasFlag(args, "--browser") || hasFlag(args, "--executable-path"))
    out.engineFlags = { ...out.engineFlags, browserFromFlags: true };
  if (!external && !hasFlag(args, "--browser")) args.push("--browser", "chrome");

  const makeTemp = () => {
    out.tempDir ??= (options.makeTempDir ?? defaultTempDir)();
    return out.tempDir;
  };

  // Read mode, Camoufox and attach mode without an identity start no Chrome, so they need no profile.
  const needsProfile = !(otherEngine && identity === undefined);
  if (!external && needsProfile && !hasFlag(args, "--user-data-dir") && !hasFlag(args, "--isolated")) {
    out.userDataDir = identity !== undefined ? identityDir(identity, env) : join(makeTemp(), "profile");
    args.push("--user-data-dir", out.userDataDir);
  }

  if (!external && !hasFlag(args, "--config") && !env.PLAYWRIGHT_MCP_CONFIG) {
    const idle = env.TURNO_BROWSER_IDLE !== undefined ? parseIdle(env.TURNO_BROWSER_IDLE) : DEFAULT_BROWSER_IDLE_MS;
    const path =
      identity !== undefined
        ? join(paths(env).identityStateDir, identity, "mcp-config.json")
        : join(makeTemp(), "mcp-config.json");
    out.config = { path, data: { timeouts: { idle } } };
    args.push("--config", path);
  }
  // Chrome's idle limit is the user's: the low-resource preset keeps it (`resolveTuning`).
  if (
    !out.config ||
    env.TURNO_BROWSER_IDLE !== undefined ||
    env.PLAYWRIGHT_MCP_IDLE_TIMEOUT !== undefined ||
    hasFlag(args, "--idle-timeout")
  )
    out.tuning = { ...out.tuning, idleSet: true };
  args.push(...suffix);
  return out;
}
