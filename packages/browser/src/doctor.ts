import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserPaths as paths, tildify } from "turno-core/paths";
import { type ProcTable, readProcTable, signalProcess } from "turno-core/process";
import { type PressureProbe, memoryPressureProbe } from "turno-core/memory";
import { type SecretStore, describeSecretStore, secretStore, windowsPowerShell } from "turno-core/secrets";
import { type ActKey, describeAct, resolveActFallback } from "./act-chain.js";
import { type BackgroundState, backgroundAlive, readBackgroundState } from "./background-state.js";
import { captchaSourceLabel, resolveCaptchaSource } from "./captcha.js";
import {
  type BrowserLaunch,
  type DetectedBrowser,
  browserLabel,
  detectBrowsers,
  findBrowser,
  isBrowserId,
  majorOf,
  profileLastVersion,
  versionFromPlist,
} from "./browsers.js";
import { profileHasCookies, readLoginRecord } from "./login.js";
import { readHealth } from "./health.js";
import { readDetectedHealth } from "./health-detect.js";
import { SAID_APART, defaultLines } from "./defaults.js";
import { effectiveSettings, exitFindings, proxyInUse } from "./effective.js";
import { identityDir, isValidIdentityId } from "./ids.js";
import { defaultChromeUserDataDir, parseAttachTarget, readAttachEndpoint } from "./engine-attach.js";
import { webkitDoctor, webkitInstallHint, webkitOptIn } from "./engine-webkit.js";
import { CODE_HELPER_VAR, codeHelper } from "./code-helper.js";
import {
  type LightpandaInfo,
  findLightpanda,
  findOrphanLightpandas,
  lightpandaCookieJar,
  lightpandaInstallHint,
} from "./engine-lightpanda.js";
import { findTurnoXvfbs, findXvfb, ownXvfbFolder, sweepOrphanXvfbs, virtualDisplayMode } from "./virtual-display.js";
import {
  type CamoufoxInfo,
  type PlaywrightCoreInfo,
  camoufoxInstallHint,
  camoufoxProfileDir,
  findCamoufox,
  findPlaywrightCore,
  playwrightCoreHint,
} from "./engine-camoufox.js";
import { findProfileChrome, sweepOrphan } from "./lifecycle.js";
import { VERIFIED_PATCHRIGHT, patchrightCoreVersion } from "./patchright.js";
import {
  PROFILE_PERMISSIONS_SKIP,
  profilePermissionFindings,
  profilePermissionsEnabled,
} from "./profile-permissions.js";
import { type AgentOptionsProblem, launchChrome } from "./chrome-launch.js";
import { totalMemory } from "./memory.js";
import { readChallenges, summarizeChallenges } from "./reputation.js";
import { inUseMessage, readRuntimeLock, runtimeLockAlive, runtimeLockPath, stopCommand } from "./runtime-lock.js";
import { PACKAGE_JSON, PACKAGE_VERSION, readServerStats } from "./runtime-stats.js";
import {
  type IdentitySettings,
  acceptLanguages,
  checkIdentitySettings,
  chromeEnv,
  systemTimezone,
} from "./settings.js";
import { windowColorCaveats, windowColorOf } from "./window-color.js";
import { extensionReport } from "./extensions.js";
import { PALETTE_NAMES, PRESENCE_OF_CURSOR, presenceOf } from "./presence.js";
import { mcpCommand, setupConfig } from "./cli/setup.js";
import { type CliNames, names } from "./names.js";
import {
  AGENTS,
  type AgentServers,
  type McpEntry,
  compareEntry,
  entryCommandFound,
  entryIdentity,
  entryDetail,
  isTurnoEntry,
  findEntry,
  readRegistrations,
  serverName,
} from "./agent-mcp.js";
import { vaultItem, vaultSite, vaultSummary } from "./vault.js";
import { NEAREST_MS, nearestSetting } from "./nearest.js";
import { enabledDriverPatches, settingEnv } from "./driver-patches/hook.js";
import { DRIVER_PATCHES } from "./driver-patches/index.js";
import { driverPatchOutcomes, serverDriverPatches, unavailableReason } from "./driver-patches/report.js";
import { changeWaitsSetting } from "./step-wait.js";
import { captureCoverSetting, strictCapturesSetting } from "./capture-mask.js";
import { type NativeHelper, nativeHelper, nativePackageName, nativeTarget } from "./native.js";
import { plannerReason, plannerSource } from "./native-core.js";
import { networkEngineClash } from "./network.js";

/**
 * `turno browser doctor`: what a browser identity needs to work, one check per row,
 * each problem with the command that fixes it, like `turno doctor`.
 *
 * - Browsers: Google Chrome and the other Chromium-based browsers found (`browsers.ts`), their
 *   versions, and a smoke launch on a throwaway profile (headless); with none, the no-admin way
 *   to get one (`install-browser`).
 * - System: a headed Chrome needs the desktop session (macOS) or a display (Linux; with
 *   TURNO_BROWSER_VIRTUAL_DISPLAY not off, Xvfb, and the Xvfb of each running server), the secret
 *   store in use (Keychain, Secret Service or Windows DPAPI, and where its files are), and the
 *   memory pressure the system reports (a warning when it is up; never a failure).
 * - Engines: Lightpanda for read mode and Camoufox with the stock Playwright it runs on (both
 *   optional; a failure only when an identity uses them), and a Lightpanda an earlier server
 *   left running.
 * - Per identity: the browser that opens its profile and whether it is installed, identity.json, who holds it (runtime lock and Chrome's profile lock), session
 *   health, challenges in the last 7 days, the opt-in network settings (`proxy`: whether
 *   the secret store has its credentials, never their value; `userAgent`), and whether the
 *   secret store has an item for each vault credential (a lookup, never a read of the value).
 * - Agents (turno-browser on its own): which agents' configs have each identity's server, a
 *   server whose command is gone, one whose identity is gone, and a config file that cannot be
 *   read. The files are only read.
 *
 * `--fix` removes runtime locks whose process is gone and stops a Chrome an earlier run left
 * behind on an identity's profile (the same sweep a server start does), and stops a Lightpanda
 * or an Xvfb an earlier server left running.
 */

export interface DoctorCheck {
  /** "chrome", "system", "engines", "identities" or "identity <id>". */
  area: string;
  level: "ok" | "warn" | "fail" | "info";
  text: string;
  /** The command that fixes it, which a person runs (or `--fix` runs, with `auto`). */
  fix?: string;
  /** True when `turno browser doctor --fix` runs `fix`. */
  auto?: boolean;
  /** The manual step, when no single command fixes it. */
  manual?: string;
}

export interface ChromeInfo {
  path: string;
  version?: string;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Run the smoke launch (default true). */
  launch?: boolean;
  /** Repair what is safe to repair, then check again. */
  fix?: boolean;
  /** Finds Chrome (tests inject one). */
  chrome?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => ChromeInfo | undefined;
  /** The Chromium-based browsers other than Google Chrome (tests inject them). */
  otherBrowsers?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => DetectedBrowser[];
  /**
   * Starts and closes a browser (Chrome, or the first other one when Chrome is missing) on a
   * temporary profile; resolves with the milliseconds it took.
   */
  smoke?: (
    env: NodeJS.ProcessEnv,
    launch?: BrowserLaunch,
    browser?: string,
    onProblem?: (problem: AgentOptionsProblem) => void,
  ) => Promise<number>;
  /** Finds Lightpanda (tests inject one). */
  lightpanda?: (env: NodeJS.ProcessEnv) => LightpandaInfo | undefined;
  /** Finds Camoufox and the stock Playwright it runs on (tests inject them). */
  camoufox?: (env: NodeJS.ProcessEnv) => CamoufoxInfo | undefined;
  playwrightCore?: (env: NodeJS.ProcessEnv) => (PlaywrightCoreInfo & { ok: boolean }) | undefined;
  /** The secret store proxy credentials come from (tests inject a fake); default: this machine's. */
  secrets?: SecretStore;
  /** Reads the memory pressure (tests inject one); default: what mcpd reads (`turno-core/memory`). */
  memory?: PressureProbe;
  /** The captcha planners' row (tests inject one); default: `plannerCheck()`. */
  planners?: () => DoctorCheck;
  /** The process table, for a Lightpanda or an Xvfb left running (tests inject one). */
  procTable?: () => ProcTable | undefined;
  /** Finds Xvfb, for the virtual display (tests inject one). */
  xvfb?: (env: NodeJS.ProcessEnv) => string | undefined;
  /** The font families fontconfig lists, undefined without it, or why it gave none (tests inject them). */
  fontFamilies?: () => string[] | string | undefined;
  /** The mcp.toml servers that run turno-browser-mcp for an identity (turno-cli reads mcp.toml). */
  servers?: readonly ServedIdentity[];
  /**
   * The turno-browser servers in the agents' config files, for the registration checks
   * (`browserEntries`): turno-browser on its own passes them; inside turno, mcp sync writes the
   * agents' configs and checks them.
   */
  agents?: { entries: readonly McpEntry[]; errors: readonly AgentServers[] };
  now?: Date;
  /** The installed patchright-core version (tests inject one). */
  patchrightVersion?: () => string | undefined;
  /** The driver file the patches edit, read as text (tests inject one). */
  driverSource?: () => string;
  /** The X displays running here, like `:99`, from their sockets (tests inject them); Linux only. */
  xDisplays?: () => string[];
  /** Where turno-input is and whether it may run (tests inject one); default: `nativeHelper()`. */
  native?: () => NativeHelper;
}

/** One mcp.toml server of an identity, as mcpd runs it. */
export interface ServedIdentity {
  /** The server's name in mcp.toml (`browser-work`). */
  name: string;
  identity: string;
  /** mcp.toml `exclusive`: one client session at a time. */
  exclusive: boolean;
  /** mcp.toml `scope`: with "session" every client session gets its own server. */
  scope: string;
  /** A `--sharing` flag in the server's args, which wins over identity.json. */
  sharing?: string;
  /** `--nearest` in the server's args, else TURNO_BROWSER_NEAREST in its env (`nearest.ts`). */
  nearest?: string;
  /** `--change-waits` in the server's args, else TURNO_BROWSER_CHANGE_WAITS in its env (`step-wait.ts`). */
  changeWaits?: string;
  /** `--strict-captures` in the server's args, else TURNO_BROWSER_STRICT_CAPTURES in its env (`capture-mask.ts`). */
  strictCaptures?: string;
  /** `--capture-cover` in the server's args, else TURNO_BROWSER_CAPTURE_COVER in its env (`capture-mask.ts`). */
  captureCover?: string;
  /** The launcher and its options as mcp.toml gives them. */
  command?: string;
  /**
   * The server's arguments and environment, as mcp.toml gives them: login and the session commands
   * read its config from them, and their TURNO_BROWSER_* variables turn driver patches on (`driver-patches/`).
   */
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  /** What `--fix` did. */
  fixed: string[];
}

const FIX = "turno browser doctor --fix";

/** CFBundleShortVersionString of a macOS Info.plist (XML). */
export const chromeVersionFromPlist = versionFromPlist;

/** The installed Google Chrome (the `chrome` channel Playwright launches) and its version. */
export function findChrome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ChromeInfo | undefined {
  const found = findBrowser("chrome", env, platform);
  return found ? { path: found.path, ...(found.version ? { version: found.version } : {}) } : undefined;
}

/** The Chromium-based browsers other than Google Chrome found on this machine. */
function otherBrowsers(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): DetectedBrowser[] {
  return detectBrowsers(env, platform).filter((b) => b.id !== "chrome");
}

/** Starts a browser headless on a throwaway profile, opens a blank page and closes it. */
async function smokeLaunch(
  env: NodeJS.ProcessEnv,
  launch: BrowserLaunch = { channel: "chrome" },
  browser = "chrome",
  onProblem?: (problem: AgentOptionsProblem) => void,
): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "turno-browser-doctor-"));
  const t0 = Date.now();
  try {
    const launchFor = { browser, env, ...(onProblem ? { onProblem } : {}) };
    const context = await launchChrome(join(dir, "profile"), launchFor, {
      ...launch,
      headless: true,
      timeout: 30_000,
      env: chromeEnv(env),
    });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto("about:blank");
    } finally {
      await context.close();
    }
    return Date.now() - t0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const firstLine = (e: unknown) => String((e as Error).message ?? e).split("\n")[0]!;

/**
 * The X servers this user runs (Xvfb included), from their sockets in /tmp/.X11-unix, lowest
 * first. A socket another user owns is left out: that display is not this user's to use.
 */
export function runningXDisplays(dir = "/tmp/.X11-unix", uid: number | undefined = process.getuid?.()): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const owned = (name: string) => {
    try {
      return uid === undefined || statSync(join(dir, name)).uid === uid;
    } catch {
      return false;
    }
  };
  return names
    .map((n) => (owned(n) ? /^X(\d+)$/.exec(n)?.[1] : undefined))
    .filter((n): n is string => n !== undefined)
    .sort((a, b) => Number(a) - Number(b))
    .map((n) => `:${n}`);
}

function systemChecks(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  xDisplays: () => string[] = () => runningXDisplays(),
  xvfb: (env: NodeJS.ProcessEnv) => string | undefined = findXvfb,
): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  if (platform === "darwin") {
    out.push({
      area: "system",
      level: "ok",
      text: "macOS: driving Chrome through its DevTools pipe needs no Accessibility or Screen Recording permission",
    });
    if (env.SSH_CONNECTION || env.SSH_TTY) {
      out.push({
        area: "system",
        level: "warn",
        text: "this is an SSH session: a headed Chrome opens only in the signed-in desktop session (where mcpd runs)",
        manual: "run the browser through mcpd, or pass --headless when you start turno-browser-mcp here",
      });
    }
  } else if (platform === "win32") {
    out.push({
      area: "system",
      level: "info",
      text: "Windows: Chrome opens in your desktop session, and the background server listens on a named pipe only your user can send requests to",
    });
  } else if (platform === "linux") {
    const mode = virtualDisplayMode(env);
    const found = mode === "off" ? undefined : xvfb(env);
    if (env.DISPLAY || env.WAYLAND_DISPLAY)
      out.push({
        area: "system",
        level: "ok",
        text: `display: ${env.WAYLAND_DISPLAY ? `Wayland ${env.WAYLAND_DISPLAY}` : `X11 ${env.DISPLAY}`}`,
      });
    else if (mode === "on" || (mode === "auto" && found)) {
      // Each server that is not headless starts an Xvfb of its own (`virtual-display.ts`).
      out.push(
        found
          ? {
              area: "system",
              level: "ok",
              text: `no display, and TURNO_BROWSER_VIRTUAL_DISPLAY is ${mode}: each server that is not headless starts its own Xvfb (${found})`,
            }
          : {
              area: "system",
              level: "fail",
              text: "TURNO_BROWSER_VIRTUAL_DISPLAY is on, and Xvfb is not installed: a server that is not headless does not start",
              manual:
                "install Xvfb with the system's package manager: apt install xvfb (Debian, Ubuntu), dnf install xorg-x11-server-Xvfb (Fedora), apk add xvfb (Alpine); or set TURNO_XVFB_PATH to its absolute path",
            },
      );
    } else {
      // A virtual display (Xvfb) started as a service is running, but this shell was not told.
      const display = xDisplays()[0];
      out.push(
        display
          ? {
              area: "system",
              level: "warn",
              text: `DISPLAY is not set, but an X server is running here on ${display}`,
              manual: `set DISPLAY=${display} where turno-browser runs: export it in your shell profile, and for user services add DISPLAY=${display} to a file in ~/.config/environment.d/`,
            }
          : {
              area: "system",
              level: "warn",
              text: "no display: a headed Chrome cannot open here",
              manual:
                "pass --headless to turno-browser-mcp, run it inside a desktop session, or give it a virtual display: install Xvfb (apt install xvfb, dnf install xorg-x11-server-Xvfb, apk add xvfb) and each server starts and stops its own (TURNO_BROWSER_VIRTUAL_DISPLAY=auto, the default, or on), wrap the command in xvfb-run -a, or run Xvfb :99 (a user service, for example) and set DISPLAY=:99 (in ~/.config/environment.d/ for user services)",
            },
      );
    }
  }
  return out;
}

/**
 * The font families `fc-list` lists (the first name of each); undefined without fontconfig, or
 * why it gave no list (it failed, or did not answer in 10 s).
 */
function fontFamilies(): string[] | string | undefined {
  const r = spawnSync("fc-list", [":", "family"], { encoding: "utf8", timeout: 10_000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
  if (r.error || r.status !== 0)
    return r.signal ? "fc-list did not answer in 10 s" : `fc-list failed (${r.error?.message ?? `exit ${r.status}`})`;
  return [
    ...new Set(
      r.stdout
        .split("\n")
        .map((l) => l.split(",")[0]!.trim())
        .filter(Boolean),
    ),
  ];
}

/** Fewer families than this, and pages fall back to the same few fonts. */
const FEW_FONT_FAMILIES = 5;

/** Linux: Chrome draws text with the fonts fontconfig finds, and a container often has almost none. */
function fontCheck(
  platform: NodeJS.Platform,
  families: () => string[] | string | undefined = fontFamilies,
): DoctorCheck[] {
  if (platform !== "linux") return [];
  const found = families();
  if (typeof found === "string")
    return [{ area: "system", level: "warn", text: `fonts not counted: ${found}`, manual: "run fc-list to see why" }];
  if (found && found.length >= FEW_FONT_FAMILIES)
    return [{ area: "system", level: "ok", text: `fonts: ${found.length} families (fc-list)` }];
  return [
    {
      area: "system",
      level: "warn",
      text: `${found ? `${found.length} font families installed` : "fontconfig (fc-list) is not installed"}, so Chrome has few fonts to draw pages with: text falls back to the same few, or shows as empty boxes`,
      manual:
        "install fontconfig and common fonts: apt install fontconfig fonts-liberation fonts-noto-core fonts-noto-color-emoji (Debian, Ubuntu); dnf install fontconfig liberation-fonts google-noto-sans-fonts google-noto-color-emoji-fonts (Fedora); apk add fontconfig font-liberation font-noto font-noto-emoji (Alpine)",
    },
  ];
}

/** Whether the installed patchright-core is the release the reputation suite last passed with. */
function patchrightCheck(version: string | undefined): DoctorCheck {
  const verified = VERIFIED_PATCHRIGHT;
  if (version === verified.version)
    return {
      area: "engines",
      level: "ok",
      text: `patchright-core ${version}: the version the reputation suite last passed with (Chrome ${verified.chrome})`,
    };
  return {
    area: "engines",
    level: "warn",
    text: `patchright-core ${version ?? "(version unreadable)"} is not ${verified.version}, the version the reputation suite last passed with: how init scripts reach pages and the automation leak checks were not verified on it`,
    manual: `install the turno-browser release as published (its npm-shrinkwrap.json pins patchright-core ${verified.version}), or run the reputation bench on this version before relying on it`,
  };
}

/**
 * The driver patches that are on, in this shell's environment (the CLI's own server) or in an
 * mcp.toml server's args or environment: each is listed (an option that is on shows here), and
 * one that cannot apply to the installed driver is a warning, since that server then runs the
 * driver as shipped. Each is off by default; none on gives no row.
 */
function driverPatchChecks(
  env: NodeJS.ProcessEnv,
  servers: readonly ServedIdentity[],
  read?: () => string,
): DoctorCheck[] {
  const where = new Map<string, string[]>();
  const on = (id: string, place: string) => where.set(id, [...(where.get(id) ?? []), place]);
  for (const p of enabledDriverPatches(env)) on(p.id, `this shell (${settingEnv(p.setting)})`);
  for (const s of servers)
    for (const p of serverDriverPatches(s.args ?? [], s.env ?? {})) on(p.id, `[server.${s.name}]`);
  const patches = DRIVER_PATCHES.filter((p) => where.has(p.id));
  return driverPatchOutcomes(patches, read).map((o): DoctorCheck => {
    const patch = patches.find((p) => p.id === o.id)!;
    const places = where.get(o.id)!.join(", ");
    return o.applied
      ? {
          area: "engines",
          level: "info",
          text: `driver patch ${o.id} is on (${patch.setting} on) in ${places}: ${patch.reason}`,
        }
      : {
          area: "engines",
          level: "warn",
          text: `driver patch ${o.id} is on in ${places}, but ${unavailableReason(o.why)}, so the driver runs as shipped there`,
          manual:
            "install the turno-browser release as published: its npm-shrinkwrap.json pins the driver version its patches are written for",
        };
  });
}

/**
 * The secret store doctor checks against: the one passed in, else this machine's (or the helper
 * `TURNO_SECRET_STORE` names). `problem` when that variable names no store turno can use.
 */
function storeFor(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  opts: DoctorOptions,
): { store?: SecretStore; problem?: string } {
  if (opts.secrets) return { store: opts.secrets };
  try {
    const store = secretStore(env, platform);
    return store ? { store } : {};
  } catch (err) {
    return { problem: firstLine(err) };
  }
}

/** The one-time code helper `browser_login` asks for emailed or texted codes, when one is set. */
function codeHelperCheck(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): DoctorCheck[] {
  try {
    const bin = codeHelper(env, platform);
    return bin ? [{ area: "system", level: "ok", text: `one-time code helper: ${bin}` }] : [];
  } catch (err) {
    return [
      {
        area: "system",
        level: "fail",
        text: `one-time code helper unusable: ${(err as Error).message}`,
        manual: `set ${CODE_HELPER_VAR}=command:<absolute path of an executable helper>, or unset it`,
      },
    ];
  }
}

/**
 * turno-input, the input helper of the optional native package (Linux only): whether it is
 * installed and has the digest this release recorded. Absent is not a problem: nothing needs it
 * yet. A mismatch is a failure, because turno-browser refuses to run that binary.
 */
function nativeCheck(platform: NodeJS.Platform, native: () => NativeHelper = nativeHelper): DoctorCheck[] {
  if (platform !== "linux") return [];
  let n: NativeHelper;
  try {
    n = native();
  } catch (err) {
    // nativeHelper reports what it finds; anything it throws is still the refused row, never a crash.
    const target = nativeTarget(platform, process.arch) ?? "linux-x64";
    n = { state: "mismatch", target, reason: (err as Error).message };
  }
  if (n.state === "ok")
    return [
      {
        area: "system",
        level: "ok",
        text: `turno-input ${n.version} (${n.target}): its SHA-256 is the one this release recorded`,
      },
    ];
  if (n.state === "absent") return [{ area: "system", level: "info", text: `turno-input not in use: ${n.reason}` }];
  return [
    {
      area: "system",
      level: "fail",
      text: `turno-input refused: ${n.reason}`,
      fix: `npm install --global turno-browser@${PACKAGE_VERSION}`,
      manual: `reinstall turno-browser so npm installs ${nativePackageName(n.target)} at the same version, with optional dependencies on`,
    },
  ];
}

/**
 * The captcha planners (move, drag, hold, path): the native addon when it loaded, else their
 * TypeScript twins, which draw the same plans. The row says which and, when it is the twin, why.
 */
export function plannerCheck(
  source: () => "native" | "TS" = plannerSource,
  reason: () => string | undefined = plannerReason,
): DoctorCheck {
  if (source() === "native")
    return { area: "system", level: "ok", text: "captcha planners: native (turno-native addon)" };
  const why = reason();
  return { area: "system", level: "info", text: `captcha planners: TS${why ? ` (${why})` : ""}` };
}

/** Which secret store holds the vault and the keychain: items on this machine, and where. */
function secretStoreCheck(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, opts: DoctorOptions): DoctorCheck {
  const { store, problem } = storeFor(env, platform, opts);
  if (problem)
    return {
      area: "system",
      level: "fail",
      text: "secret store: TURNO_SECRET_STORE names no store turno can use, so the vault and keychain: items cannot be used",
      manual: `${problem}; set TURNO_SECRET_STORE to system, or to command: and the absolute path of an executable secret helper`,
    };
  if (store) return { area: "system", level: "ok", text: `secret store: ${describeSecretStore(store)}` };
  return {
    area: "system",
    level: "info",
    text: "secret store: none found, so the vault and keychain: items cannot be used here",
    manual:
      platform === "win32"
        ? `Windows PowerShell is missing at ${windowsPowerShell(env)}`
        : platform === "darwin"
          ? "the security command is missing from PATH"
          : "install libsecret (secret-tool), or set TURNO_SECRET_STORE=command:<path> to a secret helper",
  };
}

/** The memory pressure the system reports, with the low-resource preset as the way out. */
async function memoryCheck(probe: PressureProbe): Promise<DoctorCheck> {
  const level = await probe().catch(() => "normal" as const);
  const total = totalMemory();
  if (level === "normal") return { area: "system", level: "ok", text: `memory: no pressure (${total} in all)` };
  return {
    area: "system",
    level: "warn",
    text: `memory pressure is ${level} on this machine (${total} in all): every Chrome an identity opens adds to it`,
    manual:
      "close the apps and browser sessions you do not need; where memory runs short often, turn on the low-resource preset for each identity: turno browser set <id> --resources low",
  };
}

function describeSettings(s: IdentitySettings): string {
  const parts: string[] = [];
  if (s.timezone) parts.push(`time zone ${s.timezone}`);
  const langs = acceptLanguages(s);
  if (langs) parts.push(`languages ${langs.join(", ")}`);
  if (s.region) parts.push(`region ${s.region}`);
  const fixed = parts.length ? parts.join(", ") : "no fixed time zone or languages";
  const base = s.resources === "low" ? `${fixed}; low-resource preset` : fixed;
  // The default leaves the page untouched: say the level only when set otherwise.
  const presence = presenceOf(s);
  return presence === "off" ? base : `${base}; presence ${presence}`;
}

/** The `turno identity set` flag that replaces the value a problem is about. */
function settingsFix(id: string, problem: string): string | undefined {
  const flag = (
    [
      ["timezone", "--timezone <zone>"],
      ["locale", "--locale <tag>"],
      ["languages", "--languages <tag,...>"],
      ["region", "--region <CC>"],
      ["health", "--health-url <url> --health-text <text>"],
      ["presence", "--presence auto|visual|balanced|fast|off"],
      ["cursor", "--presence auto|visual|balanced|fast|off"],
      ["color", `--color ${PALETTE_NAMES.join("|")}`],
    ] as const
  ).find(([key]) => problem.startsWith(key))?.[1];
  return flag ? `turno identity set browser:${id} ${flag}` : undefined;
}

/**
 * The mcp.toml servers of an identity: one with `--nearest on`, `--strict-captures on` or `--capture-cover off` says so (an option that is on shows
 * here), and one that lets several client sessions in (`exclusive = false`, one server for all
 * of them) on an identity that serves one session at a time is a warning: those sessions
 * silently share one current tab, and one agent's navigation replaces the page another is reading.
 */
function servingRows(id: string, settings: IdentitySettings | undefined, servers: readonly ServedIdentity[]) {
  const out: Omit<DoctorCheck, "area">[] = [];
  // "tabs" by default; attach mode is the user's own Chrome, served one session at a time.
  const byDefault = settings?.attach !== undefined ? "session" : "tabs";
  for (const server of servers) {
    if (server.identity !== id) continue;
    if (nearestSetting(server.nearest, {}))
      out.push({
        level: "info",
        text: `[server.${server.name}] in mcp.toml lists the elements nearest to a target that is not on the page under its error (--nearest on): one page snapshot of at most ${NEAREST_MS} ms on that error`,
      });
    if (changeWaitsSetting(server.changeWaits, {}))
      out.push({
        level: "info",
        text: `[server.${server.name}] in mcp.toml has person steps wait for changes the page reports instead of a 150 ms poll (--change-waits on)`,
      });
    if (strictCapturesSetting(server.strictCaptures, {}))
      out.push({
        level: "info",
        text: `[server.${server.name}] in mcp.toml takes no screenshot or PDF of a tab a secret went into while it shows that origin (--strict-captures on)`,
      });
    if (!captureCoverSetting(server.captureCover, {}))
      out.push({
        level: "warn",
        text: `[server.${server.name}] in mcp.toml takes screenshots that show password, one-time code, card, secret and vault fields as the page shows them (--capture-cover off)`,
      });
    if (server.scope === "session") continue;
    const sharing = server.sharing ?? settings?.sharing ?? byDefault;
    if (server.exclusive) {
      // A block written before tabs became the default: it works, one session at a time.
      if (sharing === "tabs" && server.sharing === undefined && settings?.sharing === undefined)
        out.push({
          level: "info",
          text: `[server.${server.name}] in mcp.toml lets one session in at a time (exclusive = true); this identity now gives each session its own tabs by default, so set exclusive = false there (and drop lease), then run turno mcp sync, to let every session in at once`,
        });
      continue;
    }
    if (sharing !== "session") continue;
    // The server's --sharing wins over identity.json, so `set --sharing tabs` would not clear it.
    if (server.sharing !== undefined) {
      out.push({
        level: "warn",
        text: `[server.${server.name}] in mcp.toml lets several sessions in (exclusive = false), but its args serve one at a time (--sharing session), so those sessions share one current tab`,
        manual: `in mcp.toml, change --sharing session to --sharing tabs in the args of [server.${server.name}], or remove it so the identity's own sharing applies, then run turno mcp sync`,
      });
      continue;
    }
    out.push({
      level: "warn",
      text: `[server.${server.name}] in mcp.toml lets several sessions in (exclusive = false), but this identity serves one at a time ("sharing": "session"${settings?.sharing === undefined ? ", the default in attach mode" : ""}), so those sessions share one current tab`,
      fix: `turno browser set ${id} --sharing tabs`,
    });
  }
  return out;
}

/**
 * The model natural language actions resolve to and where captcha solving goes, with the reason,
 * from this shell's environment (a server started by an agent or mcpd may see another one).
 */
function providerRows(id: string, settings: IdentitySettings | undefined, env: NodeJS.ProcessEnv) {
  const out: Omit<DoctorCheck, "area">[] = [];
  const act = describeAct(settings?.act as ActKey, env);
  const fallback = !settings?.act && resolveActFallback(env).kind === "none";
  out.push(
    act.path === "off" || fallback
      ? {
          level: "info",
          text: `natural language actions: ${act.path === "off" ? "off" : "only with a client that offers MCP sampling"} (${act.reason})`,
          fix: `set OPENAI_API_KEY or ANTHROPIC_API_KEY, install the Claude Code CLI or Codex, or name a provider: turno browser set ${id} --act-provider chat-completions --act-endpoint <url> --act-model <name>`,
        }
      : { level: "ok", text: `natural language actions: ${act.label} (${act.reason})` },
  );
  const captcha = resolveCaptchaSource(settings?.captcha, env);
  out.push(
    captcha.kind === "none"
      ? { level: "ok", text: `captchas go to a person (browser_request_human): ${captcha.reason}` }
      : { level: "ok", text: `captcha solver: ${captchaSourceLabel(captcha)}` },
  );
  return out;
}

/**
 * The servers of the identity that run another turno-browser than the one installed: a process
 * keeps the code it started with. The background server's state and each server's runtime report
 * say their version; a report from a version before reports had one counts as older when the
 * server started before the installed package.json was written. A pid the process table shows
 * running another program was reused: no row; one it does not show, or shows without its command
 * line, gets no stop command.
 */
function outdatedRows(
  id: string,
  env: NodeJS.ProcessEnv,
  background: BackgroundState | undefined,
  procs: () => ProcTable | undefined,
  installed = PACKAGE_VERSION,
  installedAt = statSync(PACKAGE_JSON).mtimeMs,
): Omit<DoctorCheck, "area">[] {
  const out: Omit<DoctorCheck, "area">[] = [];
  const live = background?.transport && backgroundAlive(background, process.platform, procs) ? background : undefined;
  if (live && live.version !== installed)
    out.push({
      level: "warn",
      text: `background server (pid ${live.pid}) runs turno-browser ${live.version}, another version than the installed ${installed}, until it restarts`,
      fix: `turno-browser background restart ${id} --when-idle`,
    });
  for (const s of readServerStats(id, env)) {
    if (s.pid === live?.pid) continue;
    if (s.version !== undefined ? s.version === installed : Date.parse(s.startedAt) >= installedAt) continue;
    // Windows shows no command line of another user's process: unknown, like a pid it does not show.
    const command = procs()?.get(s.pid)?.command || undefined;
    const ours = command !== undefined && /turno-browser-mcp|bin[\\/]mcp\.js/i.test(command);
    if (command !== undefined && !ours) continue;
    const runs = s.version !== undefined ? `turno-browser ${s.version}` : "an older turno-browser";
    out.push({
      level: "warn",
      text: `turno-browser-mcp (pid ${s.pid}) since ${s.startedAt} runs ${runs}, another version than the installed ${installed}, until the agent session that started it ends`,
      manual: ours ? `end that agent session, or stop the process: ${stopCommand(s.pid)}` : "end that agent session",
    });
  }
  return out;
}

function identityChecks(
  id: string,
  env: NodeJS.ProcessEnv,
  now: Date,
  servers: readonly ServedIdentity[] = [],
  installed: readonly DetectedBrowser[] = [],
  procs: () => ProcTable | undefined = () => undefined,
  platform: NodeJS.Platform = process.platform,
): DoctorCheck[] {
  const area = `identity ${id}`;
  const out: DoctorCheck[] = [];
  const add = (c: Omit<DoctorCheck, "area">) => out.push({ area, ...c });

  if (profilePermissionsEnabled(undefined, env))
    for (const finding of profilePermissionFindings(id, env, platform, camoufoxProfileDir(id, env)))
      add({
        level: "warn",
        text: `profile permissions: ${finding.path}: ${finding.reason}`,
        ...(finding.fix ? { fix: finding.fix } : { manual: `check that your account can inspect ${finding.path}` }),
      });

  const { path, settings, problems } = checkIdentitySettings(id, env);
  if (problems.length) {
    const fix = settingsFix(id, problems[0]!);
    add({
      level: "fail",
      text: `identity.json ${problems[0]!.startsWith("is ") ? problems[0] : `is invalid: ${problems.join("; ")}`}`,
      ...(fix ? { fix } : {}),
      manual: problems[0]!.startsWith("is format")
        ? "update turno-browser: npm install --global turno-browser@latest"
        : `edit or delete ${path}`,
    });
  } else if (!settings) {
    add({
      level: "info",
      text: "no identity.json: Chrome's own time zone and languages, which follow this computer",
      fix: `turno identity set browser:${id} --timezone ${systemTimezone()}`,
    });
  } else {
    add({ level: "ok", text: `identity.json: ${describeSettings(settings)}` });
    if (settings.cursor !== undefined && settings.presence === undefined)
      add({
        level: "info",
        text: `identity.json has the deprecated cursor "${settings.cursor}": presence replaces it`,
        fix: `turno identity set browser:${id} --presence ${PRESENCE_OF_CURSOR[settings.cursor]}`,
      });
  }

  if (settings) for (const c of engineRows(id, settings, env)) add(c);
  for (const e of extensionReport(id, env, settings?.extensions ?? []))
    add({
      level: e.warn ? "warn" : "ok",
      text: `extension ${e.text}`,
      ...(e.warn && e.dir
        ? { manual: `look at ${e.dir}; set it again (--extension) if you trust it, or remove it (--no-extension)` }
        : {}),
    });
  if (settings?.windowColor) {
    add({ level: "ok", text: `window color: ${windowColorOf(id).palette} (--window-color on)` });
    for (const [level, text] of windowColorCaveats(settings, identityDir(id, env), platform, env)) add({ level, text });
  }
  if (!problems.length) for (const c of providerRows(id, settings, env)) add(c);
  out.push(...browserRows(id, env, installed));
  if (!problems.length) for (const c of servingRows(id, settings, servers)) add(c);

  const lock = readRuntimeLock(id, env);
  const chrome = findProfileChrome(identityDir(id, env), { table: procs() });
  if (lock && runtimeLockAlive(lock)) {
    add({
      level: "ok",
      text: inUseMessage(id, lock)
        .replace(/^browser identity "[^"]+" is /, "")
        .replace(/\. .*$/, ""),
    });
  } else if (chrome && !chrome.leaderAlive && process.platform === "win32") {
    // Windows: a Chrome that has ended keeps the profile until it is gone; there is nothing to stop.
    add({
      level: "info",
      text: `Chrome pid ${chrome.pid} has ended and holds this profile until it finishes shutting down`,
    });
  } else if (chrome?.owner === "orphan") {
    add({
      level: "warn",
      text: `Chrome pid ${chrome.pid} was left running on this profile with no server`,
      fix: FIX,
      auto: true,
    });
  } else if (chrome) {
    add({
      level: "warn",
      text: `Chrome pid ${chrome.pid} holds this profile, but no turno process does`,
      manual: "close that Chrome window (a Chrome opened by hand, or a login of an older turno)",
    });
  } else if (lock) {
    add({
      level: "warn",
      text: `stale runtime lock of pid ${lock.nodePid} (that process is gone)`,
      fix: FIX,
      auto: true,
    });
  } else {
    add({ level: "ok", text: "not in use: no process holds it" });
  }

  // The background server `turno-browser do` starts: while it runs, an agent's server of this
  // identity refuses to launch the browser, so say it runs and how to stop it.
  const background = readBackgroundState(id, env);
  if (background?.transport && backgroundAlive(background, process.platform, procs)) {
    const idle =
      background.idleMs > 0 ? `; it exits after ${Math.round(background.idleMs / 60_000)}m without a request` : "";
    add({
      level: "info",
      text: `background server (pid ${background.pid}) since ${background.startedAt} serves it to turno-browser do; an agent's server of this identity cannot open the browser until it stops${idle}`,
      fix: `turno-browser background stop ${id}`,
    });
  }
  for (const row of outdatedRows(id, env, background, procs)) add(row);

  // A profile nobody signed in to by hand starts signed out everywhere: say so before an agent finds out.
  if (!readLoginRecord(id, env) && !profileHasCookies(id, env)) {
    add({
      level: "info",
      text: "never signed in by hand here: the agent starts signed out on every site",
      fix: `turno browser login ${id}`,
    });
  }

  const own = settings?.health;
  // The check `login` found when the person set none; health: false turns that off too.
  const detected = own === undefined ? readDetectedHealth(id, env) : undefined;
  const check = own || detected;
  const health = readHealth(id, env);
  if (own === false) {
    add({ level: "info", text: "session health check off (identity.json health: false)" });
  } else if (!check) {
    add({
      level: "info",
      text: "no session health check: a signed-out session shows up only when a page asks to sign in",
      fix: `turno identity set browser:${id} --health-url <url> --health-text <text>`,
    });
  } else if (!health || health.url !== check.url) {
    add({ level: "info", text: `health check of ${check.url}: not run yet (it runs when the browser starts)` });
  } else if (health.status === "ok") {
    add({ level: "ok", text: `signed in at ${health.url} (checked ${health.checkedAt})` });
  } else if (health.status === "needs_auth") {
    add({
      // A check turno found by itself is a guess: it warns, where the person's own fails.
      level: detected ? "warn" : "fail",
      text: `NEEDS_AUTH: not signed in at ${health.url}: ${health.detail ?? "the check failed"} (checked ${health.checkedAt})`,
      fix: `turno browser login ${id}`,
    });
  } else {
    add({
      level: "warn",
      text: `the health check of ${health.url} could not run: ${health.detail ?? "unknown error"} (checked ${health.checkedAt})`,
      manual: "check the URL and the network; the next browser start tries again",
    });
  }

  const sites = summarizeChallenges(readChallenges(id, env), now).filter((s) => s.last7d > 0);
  if (sites.length) {
    const recent = readChallenges(id, env).filter((e) => now.getTime() - Date.parse(e.ts) <= 7 * 86_400_000);
    const kinds = (["captcha", "verify", "block"] as const)
      .map((k) => [k, recent.filter((e) => e.kind === k).length] as const)
      .filter(([, n]) => n)
      .map(([k, n]) => `${n} ${k}`);
    add({
      level: "warn",
      text: `${recent.length} challenge${recent.length === 1 ? "" : "s"} in the last 7 days on ${sites.length} site${sites.length === 1 ? "" : "s"} (${kinds.join(", ")})`,
      fix: `turno browser reputation ${id}`,
    });
  }
  // What the context decides for the keys identity.json leaves out, at every launch; show lists the rest.
  if (!problems.length) {
    const effective = effectiveSettings(id, { env });
    // What the last exit lookup found, as show and status say it (no lookup is made here).
    const proxy = proxyInUse(settings, effective, env);
    for (const { text, set } of exitFindings(id, settings, effective, proxy?.server, env))
      add({ level: "warn", text, ...(set ? { fix: `turno identity set browser:${id} ${set}` } : {}) });
    // A setting this identity's engine will not run stops every launch: said here, as show says it.
    const clash = networkEngineClash(
      settings?.attach !== undefined ? "attach" : String(settings?.engine ?? "chrome"),
      settings ?? {},
    );
    if (clash)
      add({
        level: "warn",
        text: `a setting does not go with this identity's engine: ${clash}. The browser will not start until it is removed`,
      });
    // The opt-ins that decide where a launch goes and how it looks, listed as show lists them.
    if (settings?.egress)
      add({
        level: "info",
        text: `egress ${settings.egress.rotation} over ${settings.egress.rows.join(", ")}: the exit changes on each new start, and a server keeps it for its later browsers`,
      });
    if (settings?.shape) add({ level: "info", text: `shape ${settings.shape.profile}: read at every start` });
    const decided = defaultLines(effective, "auto", SAID_APART);
    if (decided.length)
      add({
        level: "info",
        text: `decided at launch: ${decided.join("; ")} (turno browser show ${id} lists every default)`,
      });
  }
  return out;
}

const ENABLE_DEBUGGING = "start Chrome, open chrome://inspect/#remote-debugging and turn remote debugging on";

/** What an identity's engine needs (identity.json `engine`, `attach`); none for Chrome. */
/** How the chrome engine launches a browser found here. */
function launchOf(b: DetectedBrowser): BrowserLaunch {
  return b.id === "chrome-for-testing" ? { channel: "chrome-for-testing" } : { executablePath: b.path };
}

/**
 * Which browser opens the identity's profile (identity.json `browser`, or Google Chrome), whether
 * it is installed, and whether the profile was last opened by a newer version than it.
 */
function browserRows(id: string, env: NodeJS.ProcessEnv, installed: readonly DetectedBrowser[]): DoctorCheck[] {
  const area = `identity ${id}`;
  const { settings, problems } = checkIdentitySettings(id, env);
  if (
    problems.length ||
    settings?.engine === "lightpanda" ||
    settings?.engine === "camoufox" ||
    settings?.engine === "webkit"
  )
    return [];
  if (settings?.attach !== undefined) return [];
  const choice = settings?.browser ?? "chrome";
  const from = settings?.browser === undefined ? "the default" : "identity.json browser";
  const last = profileLastVersion(identityDir(id, env));
  let found: DetectedBrowser | undefined;
  if (isBrowserId(choice)) found = installed.find((b) => b.id === choice);
  else if (existsSync(choice)) found = { id: "chromium", label: choice, path: choice };
  if (!found) {
    const other = installed[0];
    const force = last !== undefined && settings?.keychain !== "system" ? " --force" : "";
    return [
      {
        area,
        level: "fail",
        text: `browser: ${browserLabel(choice)} (${from}) is not installed, so this identity's browser does not start`,
        fix: other ? `turno browser set ${id} --browser ${other.id}${force}` : "turno browser install-browser",
        manual: `install ${browserLabel(choice)}, or pick another browser: turno browser set ${id} --browser <name>`,
      },
    ];
  }
  const out: DoctorCheck[] = [
    {
      area,
      level: "ok",
      text: `browser: ${found.label}${found.version ? ` ${found.version}` : ""} (${from})`,
    },
  ];
  const lastMajor = majorOf(last);
  const major = majorOf(found.version);
  if (lastMajor !== undefined && major !== undefined && lastMajor > major)
    out.push({
      area,
      level: "warn",
      text: `the profile was last opened by version ${last}, newer than ${found.label} ${found.version}: an older browser can refuse a profile whose data a newer one upgraded`,
      manual: `update ${found.label}, or open the profile with the browser that last used it`,
    });
  return out;
}

function engineRows(id: string, settings: IdentitySettings, env: NodeJS.ProcessEnv): Omit<DoctorCheck, "area">[] {
  if (settings.engine === "camoufox")
    return [
      {
        level: "info",
        text: `Camoufox: its own Firefox profile in ${camoufoxProfileDir(id, env)}, not the Chrome profile (sign-ins do not carry over)`,
        fix: `turno browser set ${id} --engine chrome`,
      },
    ];
  if (settings.engine === "lightpanda")
    return [
      {
        level: "info",
        text: `read mode on Lightpanda: its own cookies in ${lightpandaCookieJar(id, env)}, not the Chrome profile`,
        fix: `turno browser set ${id} --engine chrome`,
      },
    ];
  if (settings.attach === undefined) return [];
  const target = parseAttachTarget(settings.attach);
  if ("error" in target) return [];
  try {
    const endpoint = readAttachEndpoint(target, env);
    return [
      {
        level: "ok",
        text: `attach: a Chrome listens at ${endpoint.replace(/\/devtools\/.*$/, "")}; it asks you to allow each new connection, and the agent then sees every window of that profile`,
      },
    ];
  } catch {
    const dir = target.kind === "dir" ? target.dir : target.kind === "auto" ? defaultChromeUserDataDir(env) : undefined;
    return [
      {
        level: "warn",
        text: `attach: no Chrome with remote debugging on${dir ? ` for ${dir}` : ""}, so the next tool call fails`,
        manual: ENABLE_DEBUGGING,
      },
    ];
  }
}

/** The Xvfb of each running server's virtual display, and one a server that is gone left running. */
function xvfbChecks(table: ProcTable | undefined): DoctorCheck[] {
  if (!table) return [];
  const owned = findTurnoXvfbs(table);
  const out: DoctorCheck[] = [];
  // Another user's Xvfbs are theirs to look after: only this user's folders count.
  const mine = owned.filter((x) => ownXvfbFolder(x.dir));
  const live = mine.filter((x) => !x.orphan).map((x) => x.pid);
  const stray = mine.filter((x) => x.orphan).map((x) => x.pid);
  if (live.length)
    out.push({
      area: "system",
      level: "info",
      text: `virtual display: Xvfb pid ${live.join(", ")}, each owned by a running server`,
    });
  if (stray.length)
    out.push({
      area: "system",
      level: "warn",
      text: `Xvfb pid ${stray.join(", ")} was left running by a server that is gone`,
      fix: FIX,
      auto: true,
    });
  return out;
}

/** A `lightpanda serve` that a turno-browser-mcp started and that outlived it. */
function strayLightpandas(table: ProcTable | undefined): number[] {
  return table ? findOrphanLightpandas("any", table).map((o) => o.pid) : [];
}

function engineChecks(opts: DoctorOptions, env: NodeJS.ProcessEnv, ids: string[]): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  const area = "engines";
  const lightpanda = (opts.lightpanda ?? findLightpanda)(env);
  const users = ids.filter((id) => checkIdentitySettings(id, env).settings?.engine === "lightpanda");
  const platform = opts.platform ?? process.platform;
  const hint = lightpandaInstallHint(platform);
  const install = platform === "darwin" || platform === "linux" ? { fix: hint } : { manual: hint };
  if (lightpanda)
    out.push({
      area,
      level: "ok",
      text: `Lightpanda${lightpanda.version ? ` ${lightpanda.version}` : ""} at ${lightpanda.path} (read mode)${
        users.length ? "" : `; no identity uses it yet: turno browser set <id> --engine lightpanda for read-only work`
      }`,
    });
  else if (users.length)
    out.push({
      area,
      level: "fail",
      text: `Lightpanda not found, and read mode needs it for ${users.map((u) => `browser:${u}`).join(", ")}`,
      ...install,
    });
  else
    out.push({
      area,
      level: "info",
      text: "Lightpanda not found: only read mode (--engine lightpanda) needs it, and turno never downloads it",
      ...install,
    });
  out.push(...camoufoxChecks(opts, env, ids, platform));
  if (webkitOptIn(env) || ids.some((id) => checkIdentitySettings(id, env).settings?.engine === "webkit")) {
    const problem = webkitDoctor(env);
    if (problem)
      out.push({ area, level: "fail", text: `WebKit is not ready: ${problem}`, manual: webkitInstallHint() });
    else out.push({ area, level: "ok", text: "WebKit and its required system libraries are present." });
  }
  const stray = strayLightpandas((opts.procTable ?? readProcTable)());
  if (stray.length)
    out.push({
      area,
      level: "warn",
      text: `Lightpanda pid ${stray.join(", ")} was left running by a server that is gone`,
      fix: FIX,
      auto: true,
    });
  return out;
}

/** Camoufox and the stock Playwright it runs on: a failure only when an identity uses the engine. */
function camoufoxChecks(opts: DoctorOptions, env: NodeJS.ProcessEnv, ids: string[], platform: NodeJS.Platform) {
  const out: DoctorCheck[] = [];
  const area = "engines";
  const users = ids.filter((id) => checkIdentitySettings(id, env).settings?.engine === "camoufox");
  const needed = users.length > 0;
  const who = users.map((u) => `browser:${u}`).join(", ");
  const camoufox = (opts.camoufox ?? findCamoufox)(env);
  const fix = camoufoxInstallHint(platform);
  if (camoufox)
    out.push({
      area,
      level: "ok",
      text: `Camoufox${camoufox.version ? ` (${camoufox.version})` : ""} at ${camoufox.path}`,
    });
  else if (needed)
    out.push({ area, level: "fail", text: `Camoufox not found, and the camoufox engine needs it for ${who}`, fix });
  else
    out.push({
      area,
      level: "info",
      text: "Camoufox not found: only the camoufox engine (--engine camoufox) needs it, and turno never downloads it",
      fix,
    });
  const pw = (opts.playwrightCore ?? findPlaywrightCore)(env);
  const pwFix = playwrightCoreHint();
  if (pw?.ok) out.push({ area, level: "ok", text: `playwright-core ${pw.version} at ${pw.dir} (for Camoufox)` });
  else if (pw)
    out.push({
      area,
      level: needed ? "fail" : "warn",
      text: `playwright-core ${pw.version} at ${pw.dir} is not the version patchright-core is built on, so Camoufox cannot run on it`,
      fix: pwFix,
    });
  else if (needed)
    out.push({
      area,
      level: "fail",
      text: `playwright-core not found, and Camoufox runs on stock Playwright (patchright-core drives Chromium only): needed for ${who}`,
      fix: pwFix,
    });
  else if (camoufox)
    out.push({
      area,
      level: "info",
      text: "playwright-core not found: the camoufox engine runs on stock Playwright, since patchright-core drives Chromium only",
      fix: pwFix,
    });
  return out;
}

/**
 * The opt-in network settings of an identity: where its traffic goes, and whether the secret
 * store holds the proxy credentials (it asks whether the item exists, never reads its value).
 */
async function networkRows(id: string, env: NodeJS.ProcessEnv, opts: DoctorOptions): Promise<DoctorCheck[]> {
  const settings = checkIdentitySettings(id, env).settings;
  const out: DoctorCheck[] = [];
  const area = `identity ${id}`;
  if (settings?.userAgent === "coherent")
    out.push({
      area,
      level: "info",
      text: "userAgent coherent: the installed Chrome's own user agent and client hints, with the identity's languages and time zone, checked at every launch",
    });
  const proxy = settings?.proxy;
  if (!proxy) return out;
  out.push({
    area,
    level: "info",
    text: `proxy ${proxy.server}: the proxy's operator sees where this identity goes (and the content of plain http:// pages), and sites see the proxy's address`,
  });
  const refs = [proxy.username, proxy.password].filter((r): r is string => r?.startsWith("keychain:") === true);
  if (!refs.length) return out;
  const { store, problem } = storeFor(env, opts.platform ?? process.platform, opts);
  // A TURNO_SECRET_STORE that names no store is one failure, under system.
  if (problem) return out;
  if (!store) {
    out.push({
      area,
      level: "fail",
      text: "the proxy credentials are in the secret store, and this machine has none",
      manual:
        "install libsecret (secret-tool), set TURNO_SECRET_STORE=command:<path> to a secret helper, or use a proxy without a password",
    });
    return out;
  }
  for (const ref of refs) {
    const item = ref.slice("keychain:".length);
    const has = await store.has(item).catch(() => false);
    if (has) out.push({ area, level: "ok", text: `proxy credentials: ${store.label} item "${item}" is there` });
    else
      out.push({
        area,
        level: "fail",
        text: `proxy credentials: ${store.label} has no item "${item}", so the browser does not start`,
        fix: `turno secret set ${item}`,
      });
  }
  return out;
}

/** Whether the secret store has an item for each credential of the vault: lookups only, never a value. */
async function vaultRows(id: string, env: NodeJS.ProcessEnv, opts: DoctorOptions): Promise<DoctorCheck[]> {
  const sites = vaultSummary(id, env)?.sites ?? [];
  if (!sites.length) return [];
  const area = `identity ${id}`;
  const { store, problem } = storeFor(env, opts.platform ?? process.platform, opts);
  // A TURNO_SECRET_STORE that names no store is one failure, under system.
  if (problem) return [];
  if (!store)
    return [
      {
        area,
        level: "fail",
        text: `the vault has ${sites.length} credential${sites.length === 1 ? "" : "s"} in the secret store, and this machine has none`,
        manual:
          "install libsecret (secret-tool) or set TURNO_SECRET_STORE=command:<path> to a secret helper, then add them again with turno browser vault add <identity> <site> --url <sign-in page> --replace",
      },
    ];
  const missing: string[] = [];
  for (const site of sites) {
    try {
      if (!(await store.has(vaultItem(id, site)))) missing.push(site);
    } catch (err) {
      return [
        {
          area,
          level: "warn",
          text: `the ${store.label} did not answer for the vault: ${firstLine(err)}`,
          manual: "unlock the keychain (or the Secret Service) and run doctor again",
        },
      ];
    }
  }
  const out: DoctorCheck[] = [];
  if (missing.length < sites.length)
    out.push({
      area,
      level: "ok",
      text: `vault: ${store.label} has the credentials of ${sites.filter((s) => !missing.includes(s)).join(", ")}`,
    });
  for (const site of missing)
    out.push({
      area,
      level: "fail",
      text: `vault: ${store.label} has no item for the credentials of ${site}, so browser_login cannot sign in there`,
      fix: `turno browser vault add ${id} ${site} --url <sign-in page> --replace`,
    });
  return out;
}

/**
 * The vault's passkeys, from the index alone (never a value): which sites hold them, and whether
 * this identity can use them (its engine has Chrome's virtual authenticator, its policy allows them).
 */
function passkeyRows(id: string, env: NodeJS.ProcessEnv): DoctorCheck[] {
  const sites = (vaultSummary(id, env)?.sites ?? [])
    .map((s) => vaultSite(id, s, env)?.site)
    .filter((s) => (s?.passkeys ?? 0) > 0);
  if (!sites.length) return [];
  const area = `identity ${id}`;
  const listed = sites.map((s) => `${s!.site} (${s!.passkeys})`).join(", ");
  const { settings } = checkIdentitySettings(id, env);
  const engine = settings?.attach === undefined ? settings?.engine : undefined;
  const policy = settings?.policy;
  if (engine === "camoufox" || engine === "lightpanda")
    return [
      {
        area,
        level: "warn",
        text: `vault: passkeys for ${listed}, which ${engine === "camoufox" ? "Camoufox" : "read mode"} cannot use (no virtual authenticator): browser_login signs in with the password there`,
        fix: `turno browser set ${id} --engine chrome`,
      },
    ];
  if (policy?.disabled?.includes("passkey") || policy?.passkey?.userVerification === "person")
    return [
      {
        area,
        level: "info",
        text: `vault: passkeys for ${listed}, which the identity's policy keeps browser_login from using (${policy.disabled?.includes("passkey") ? '"passkey" is disabled' : 'passkey.userVerification is "person"'})`,
      },
    ];
  return [{ area, level: "ok", text: `vault: passkeys for ${listed}; browser_login signs in with them` }];
}

/**
 * Which agents have each identity's server, and the servers that point nowhere. Their fix is
 * `turno-browser setup` in either host: only turno-browser on its own has `setup` (turno gives
 * agents an identity through mcp.toml), so it is not written as a `turno browser` command.
 */
function agentRows(ids: readonly string[], env: NodeJS.ProcessEnv, agents: NonNullable<DoctorOptions["agents"]>) {
  const out: DoctorCheck[] = [];
  for (const e of agents.errors)
    out.push({
      area: "agents",
      level: "warn",
      text: `could not read ${AGENTS[e.agent].label}'s config ${tildify(e.file, env)}: ${e.error}`,
      manual: "fix the file by hand; doctor only reads it, to see which identities the agent has",
    });
  const registrations = ids.flatMap((id) =>
    readRegistrations(id, env)
      .filter((r) => r.file === AGENTS[r.agent].file(env) && r.server === serverName(id))
      .map((r) => ({ ...r, id })),
  );
  const other = agents.entries.filter((e) => !registrations.some((r) => r.agent === e.agent && r.server === e.server));
  const { command, args: lead } = mcpCommand(env);
  for (const e of other) {
    if (e.unread || e.transport) continue;
    const id = entryIdentity(e);
    if (id === undefined || ids.includes(id)) continue;
    const remove = AGENTS[e.agent].remove?.(e.server);
    out.push({
      area: "agents",
      level: "warn",
      text: `${AGENTS[e.agent].label} still has the MCP server ${e.server} (${tildify(e.file, env)}), and there is no identity "${id}"`,
      ...(remove
        ? { fix: remove.join(" ") }
        : { manual: `delete the "${e.server}" entry from ${tildify(e.file, env)}` }),
    });
  }
  for (const id of ids) {
    const area = `identity ${id}`;
    const mine = other.filter((e) => entryIdentity(e) === id);
    const recorded = registrations.filter((r) => r.id === id);
    for (const r of recorded) {
      const agent = AGENTS[r.agent];
      if (agents.errors.some((e) => e.agent === r.agent)) continue;
      const entry = findEntry(r.agent, id, env);
      const state = compareEntry(entry, command, setupConfig(r.agent, id, command, lead).args);
      const file = tildify(r.file, env);
      if (!entry) {
        out.push({
          area,
          level: "warn",
          text: `${agent.label} no longer has ${r.server}, which init registered in ${file}`,
          fix: `turno-browser setup ${r.agent} --identity ${id}`,
        });
      } else if (state === "gateway" || state === "remote" || state === "unreadable") {
        out.push({ area, level: "info", text: `${r.server} in ${file} ${entryDetail[state]}. Leave it as it is.` });
      } else if (
        state === "match" ||
        // Another installation of turno-browser, named for this identity in its arguments, still serves it.
        ((state === "command" || state === "args") &&
          isTurnoEntry(entry) &&
          entryIdentity({ ...entry, server: "" }) === id)
      ) {
        mine.push(entry);
      } else if (state === "command") {
        const remove = agent.remove?.(r.server);
        const removal = remove ? `run ${remove.join(" ")}` : `delete "${r.server}" from ${file}`;
        out.push({
          area,
          level: "warn",
          text: `${r.server} in ${file} runs another command (${entry.command})`,
          manual: `To replace it, ${removal}, then run turno-browser setup ${r.agent} --identity ${id}. Or leave it as it is.`,
        });
      } else {
        out.push({
          area,
          level: "warn",
          text: `${r.server} in ${file} has different ${state === "args" ? "arguments" : "environment settings"}`,
          manual: `Run turno-browser init --agent ${r.agent} --identity ${id} again to review the entry.`,
        });
      }
    }
    for (const e of mine) {
      const label = AGENTS[e.agent].label;
      if (e.enableWith)
        out.push({
          area,
          level: "warn",
          text: `${label} has ${e.server} in ${tildify(e.file, env)}, but it is disabled there, so the agent does not start it`,
          fix: e.enableWith.join(" "),
        });
      else if (entryCommandFound(e, env))
        out.push({ area, level: "ok", text: `${label} has it (${e.server} in ${tildify(e.file, env)})` });
      else
        out.push({
          area,
          level: "warn",
          text: `${label} runs ${e.server} with ${e.command ?? "no command"}, which is not there`,
          fix: `turno-browser setup ${e.agent} --identity ${id}`,
        });
    }
    if (!mine.length && !recorded.length)
      out.push({
        area,
        level: "info",
        text: `no agent here has ${serverName(id)} in its config`,
        fix: `turno-browser setup <agent> --identity ${id}`,
      });
  }
  return out;
}

/** Every identity id, including profile dirs with an identity.json only. */
function identityIds(env: NodeJS.ProcessEnv): string[] {
  try {
    return readdirSync(paths(env).identitiesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isValidIdentityId(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

async function collect(
  opts: DoctorOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  now: Date,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const chrome = (opts.chrome ?? findChrome)(env, platform);
  const others = (opts.otherBrowsers ?? otherBrowsers)(env, platform);
  if (chrome)
    checks.push({
      area: "chrome",
      level: "ok",
      text: `Google Chrome${chrome.version ? ` ${chrome.version}` : ""} at ${chrome.path}`,
    });
  for (const b of others)
    checks.push({ area: "chrome", level: "ok", text: `${b.label}${b.version ? ` ${b.version}` : ""} at ${b.path}` });
  if (!chrome && others.length)
    checks.push({
      area: "chrome",
      level: "info",
      text: `Google Chrome is not installed; ${others.map((b) => b.label).join(", ")} can run identities instead (identity.json browser)`,
      fix: `turno browser set <id> --browser ${others[0]!.id}`,
    });
  else if (!chrome)
    checks.push({
      area: "chrome",
      level: "fail",
      text: "Google Chrome not found, and no other Chromium-based browser (Edge, Brave, Chromium, Chrome for Testing)",
      fix: "turno browser install-browser",
      manual: `turno browser install-browser downloads Chrome for Testing into your user cache with no admin password; or install Google Chrome (https://www.google.com/chrome/)${platform === "win32" ? ", or with winget for your user alone: winget install --id Google.Chrome.EXE --scope user" : ""}`,
    });
  // The test launch uses Chrome, or the first other browser when Chrome is missing.
  const first = others[0];
  const target = chrome
    ? { name: "Chrome", launch: { channel: "chrome" } as BrowserLaunch, browser: "chrome" }
    : first
      ? { name: first.label, launch: launchOf(first), browser: first.id }
      : undefined;
  if (opts.launch === false) checks.push({ area: "chrome", level: "info", text: "smoke launch skipped (--no-launch)" });
  else if (!target) checks.push({ area: "chrome", level: "info", text: "smoke launch skipped: no browser to start" });
  else {
    try {
      const ms = await (opts.smoke ?? smokeLaunch)(env, target.launch, target.browser, (problem) =>
        // Report the config problem alongside the smoke launch result.
        checks.push({
          area: "chrome",
          level: "warn",
          text: `the agent's browser options could not be read from ${problem.source}: ${problem.message}. Chrome starts with its default launch options`,
          manual: "fix that config: the agent's browser cannot start with it either",
        }),
      );
      checks.push({
        area: "chrome",
        level: "ok",
        text: `smoke launch: ${target.name} started and closed in ${(ms / 1000).toFixed(1)}s on a temporary profile`,
      });
    } catch (err) {
      checks.push({
        area: "chrome",
        level: "fail",
        text: `smoke launch failed: ${firstLine(err)}`,
        manual: `open ${target.name} by hand once; on Linux install its system libraries`,
      });
    }
  }
  // One read of the process table, after the smoke launch, for every check that looks at it.
  const table = (opts.procTable ?? readProcTable)();
  const procs = () => table;
  checks.push(
    ...systemChecks(env, platform, opts.xDisplays, opts.xvfb),
    ...xvfbChecks(table),
    ...fontCheck(platform, opts.fontFamilies),
    secretStoreCheck(env, platform, opts),
    ...codeHelperCheck(env, platform),
    ...nativeCheck(platform, opts.native),
    opts.planners?.() ?? plannerCheck(),
    await memoryCheck(opts.memory ?? memoryPressureProbe()),
  );
  const ids = identityIds(env);
  if (platform === "win32" && profilePermissionsEnabled(undefined, env))
    checks.push({ area: "identities", level: "info", text: PROFILE_PERMISSIONS_SKIP });
  checks.push(
    ...engineChecks({ ...opts, procTable: procs }, env, ids),
    patchrightCheck((opts.patchrightVersion ?? patchrightCoreVersion)()),
    ...driverPatchChecks(env, opts.servers ?? [], opts.driverSource),
  );
  if (!ids.length)
    checks.push({
      area: "identities",
      level: "info",
      text: "no browser identities yet",
      fix: "turno identity add browser:<id>",
    });
  const installed = [...(chrome ? [{ id: "chrome" as const, label: "Google Chrome", ...chrome }] : []), ...others];
  for (const id of ids)
    checks.push(
      ...identityChecks(id, env, now, opts.servers, installed, procs, platform),
      ...(await networkRows(id, env, opts)),
      ...(await vaultRows(id, env, opts)),
      ...passkeyRows(id, env),
    );
  if (opts.agents) checks.push(...agentRows(ids, env, opts.agents));
  return checks;
}

/** Repairs what is safe: stale runtime locks, a Chrome left running with no server, a stray Lightpanda or Xvfb. */
async function repair(env: NodeJS.ProcessEnv, opts: DoctorOptions): Promise<string[]> {
  const done: string[] = [];
  // One read for the stray Lightpanda and Xvfb processes; each identity's Chrome reads its own.
  const table = (opts.procTable ?? readProcTable)();
  for (const pid of strayLightpandas(table)) {
    signalProcess(pid, "SIGTERM");
    done.push(`stopped Lightpanda pid ${pid}, left running by a server that is gone`);
  }
  for (const swept of await sweepOrphanXvfbs({ table: table ?? new Map() }))
    done.push(
      swept.action === "survived"
        ? `Xvfb pid ${swept.pid} did not stop`
        : `stopped Xvfb pid ${swept.pid}, left running by a server that is gone`,
    );
  for (const id of identityIds(env)) {
    const lock = readRuntimeLock(id, env);
    if (lock && !runtimeLockAlive(lock)) {
      rmSync(runtimeLockPath(id, env), { force: true });
      done.push(`${id}: removed the stale runtime lock of pid ${lock.nodePid}`);
    }
    const swept = await sweepOrphan(identityDir(id, env));
    if (swept.action === "exited" || swept.action === "killed")
      done.push(`${id}: closed Chrome pid ${swept.pid}, left running with no server`);
    else if (swept.action === "survived") done.push(`${id}: Chrome pid ${swept.pid} did not stop`);
  }
  return done;
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? new Date();
  let checks = await collect(opts, env, platform, now);
  const fixed: string[] = [];
  if (opts.fix && checks.some((c) => c.auto && (c.level === "warn" || c.level === "fail"))) {
    fixed.push(...(await repair(env, opts)));
    checks = await collect({ ...opts, launch: false }, env, platform, now).then((again) => {
      // Keep the smoke launch result of the first pass: it does not change with a repair.
      const smoke = checks.find((c) => c.area === "chrome" && /^smoke launch/.test(c.text));
      return smoke ? again.map((c) => (c.area === "chrome" && /^smoke launch/.test(c.text) ? smoke : c)) : again;
    });
  }
  return { checks: checks.map(named), fixed };
}

/**
 * A line of a check with the commands named as `n` types them: the checks are written with
 * turno's names (the troubleshooting docs are generated from them), and turno-browser on its own
 * prints `turno-browser set <id> ...` instead. A `turno-browser <command>` stays as it is.
 */
export function withNames(line: string, n: CliNames): string {
  if (n.browser === "turno browser") return line;
  return line
    .replace(/turno identity (\w+) browser:(\S+)/g, (_m, sub: string, id: string) => n.identity(sub, id))
    .replace(/turno secret set (\S+)/g, (_m, item: string) => n.secretSet(item))
    .replace(/turno browser /g, `${n.browser} `);
}

/** A check's fix and text with the commands named the way this process's host types them. */
function named(check: DoctorCheck): DoctorCheck {
  const n = names();
  if (n.browser === "turno browser") return check;
  const swap = (s: string) => withNames(s, n);
  return {
    ...check,
    text: swap(check.text),
    ...(check.fix ? { fix: swap(check.fix) } : {}),
    ...(check.manual ? { manual: swap(check.manual) } : {}),
  };
}
