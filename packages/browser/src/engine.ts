import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Browser, BrowserContext, Page } from "patchright-core";
import { droppedChromeDefaults, storagePartitioningArgs } from "./chrome-features.js";
import { launchConfigured, isChromeForTestingOnLinux } from "./chrome-launch.js";
import { requireCdp } from "./cdp-gate.js";
import { headlessDisplayArgs, primaryDisplay } from "./display.js";
import { type AttachTarget, createAttachEngine, parseAttachTarget } from "./engine-attach.js";
import { camoufoxProfileDir, createCamoufoxEngine } from "./engine-camoufox.js";
import { capsEngineClash } from "./defaults.js";
import { createLightpandaEngine } from "./engine-lightpanda.js";
import { WEBKIT_ATTACH, createWebKitEngine, webkitOptIn } from "./engine-webkit.js";
import { type ProfileChrome, findProfileChrome, startedChromePid, waitForEndingChrome } from "./lifecycle.js";
import { chromeProxy, chromeUserAgent, pinUserAgent, verifyCoherence } from "./network-chrome.js";
import { type ResolvedProxy, componentUpdatesEngineClash, networkEngineClash } from "./network.js";
import { policyEngineClash } from "./policy.js";
import { type PrivateNetwork, withPrivateNetwork } from "./private-network.js";
import { reportProfilePermissions } from "./profile-permissions.js";
import { type BrowserId, type ResolvedBrowser, launchedBrowser, resolveBrowser } from "./browsers.js";
import { acquireRuntimeLock } from "./runtime-lock.js";
import { applyPermissions, permissionsEngineClash } from "./permissions.js";
import { replaceStartupTab } from "./startup-tab.js";
import { quietPasswordServices } from "./chrome-prefs.js";
import { type WindowColorOutcome, identityWindowColor } from "./window-color.js";
import { setDockTile } from "./dock-tile.js";
import { identitySignInHosts } from "./session-cookies-summary.js";
import {
  keepSessionCookiesNoEffect,
  launchWithoutLastSessionTabs,
  noteSessionCookies,
  sessionCookieArgs,
  watchSessionCookies,
} from "./session-cookies.js";
import {
  type IdentitySettings,
  keychainArgs,
  launchSettings,
  readIdentitySettings,
  recordEngineClash,
  SYSTEM_MEDIA,
  systemTimezone,
  chromeEnv,
} from "./settings.js";
import type { HumanizeLevel } from "./humanize.js";
import { type Tuning, launchTuning } from "./tuning.js";
import { IdleTimer, idleMs } from "./idle-timer.js";
import { type ClientInfo, type IdleTimerLike, type McpConfig, upstream } from "./upstream.js";
import { names } from "./names.js";
import { SIDE_PANEL_SWITCH } from "./side-panel.js";
import { extensionReport, extensionsEngineClash, extensionsToLoad, loadExtensions } from "./extensions.js";
import { geolocationEngineClash, geolocationToolRefusal, launchGeolocation } from "./geolocation.js";
import { flagValues } from "./argv.js";
import type { ExitProxy } from "./exit-geo.js";
import type { ExitPlan, LaunchKind } from "./exits.js";
import { applyShape, describeShape, readShapeProfile, writeLaunchRecord } from "./shapes.js";

/**
 * Where the browser context behind an MCP session comes from. The host asks an
 * engine for a context when a session first needs the browser, and again after the browser
 * closed (idle limit, `browser_close`); it never launches a browser any other way. This module
 * and the `engine-*.ts` modules are the only code that knows how each engine starts.
 *
 * - `chrome`: the default. turno launches the installed Chrome itself, as a Patchright
 *   persistent context on the profile it chose (the identity's, or a temporary one), with the
 *   launch options upstream would use, so the profile and the tools see the same browser.
 * - `upstream`: every other mode (`--isolated`, `--cdp-endpoint`, `--endpoint`, `--extension`,
 *   `--shared-browser-context`, another browser than Chromium), handed to upstream's
 *   `createBrowserWithInfo` exactly as the stock program does.
 * - `lightpanda`: read mode on Lightpanda (`engine-lightpanda.ts`), chosen explicitly.
 * - `attach`: the Chrome the user already has open (`engine-attach.ts`), chosen explicitly.
 * - `camoufox`: Camoufox, a Firefox build, on stock Playwright (`engine-camoufox.ts`), chosen
 *   explicitly.
 *
 * Which one runs is decided at every launch (`engineChoice`): a server flag (`--engine`,
 * `--attach`) wins over identity.json (`engine`, `attach`), which is read at every launch like
 * the rest of it; without either, the config decides between `chrome` and `upstream`. Another
 * engine is one more `Engine` and one more case in `createEngine`; the host only sees
 * `LaunchedBrowser`.
 */

export type EngineId = "chrome" | "upstream" | "lightpanda" | "attach" | "camoufox" | "webkit";

export interface LaunchedBrowser {
  /** The directory passed to the browser for live trace files. */
  tracesDir?: string;
  engine: EngineId;
  /** The context the tools drive. */
  context: BrowserContext;
  /** The browser process, when turno started it and can name it. */
  pid?: number;
  /** Closes the session's browser (or leaves a shared one to the last session). */
  close(): Promise<void>;
  /**
   * False once the browser started closing (idle limit, a crash). Playwright may report the
   * close a moment after Chrome has exited, so the host asks before reusing a browser.
   */
  isOpen(): boolean;
  /** Closes the browser after the configured time without a tool call. */
  idleTimer?: IdleTimerLike;
  /**
   * True when the browser is the user's own (attach mode): the host opens a tab of its own as
   * the current tab, the tab governor touches only the agent's tabs, and nothing is brought to
   * the front.
   */
  userBrowser?: boolean;
  /** Marks a page as opened by the agent, so `close` closes it (attach mode). */
  own?(page: Page): void;
  /** The identity's proxy as the launch resolved it, credentials included (the exit check uses it). */
  proxy?: ResolvedProxy;
  /** The browser the chrome engine launched (`launchedBrowser`), for the reputation log. */
  browser?: BrowserId | "other";
  cdp?: { pin?: (page: Page) => Promise<void>; restorePermissions(): Promise<void> };
  /** The humanize level this launch runs with (a shape profile may set it): the host reads it. */
  humanizeLevel?: string;
  /** The named exit the rotation chose for this launch (`egress`): the network tools name it. */
  exit?: string;
}

export interface LaunchRequest {
  config: McpConfig;
  clientInfo: ClientInfo;
  /** The parsed command line options (upstream reads `--extension` details from them). */
  cliOptions: Record<string, unknown>;
  /** The session title the browser is bound under (`browser.bind`), "<client> (2)" for a second one. */
  title: string;
  /** The identity whose profile this is (`--identity`), for its settings and runtime lock. */
  identity?: IdentityRef;
  /** How to run this browser; the chrome engine applies `backgroundThrottling`. */
  tuning?: Tuning;
  /** Hides a secret the launch read (proxy credentials) from every tool result. */
  secret?: (value: string, label: string) => void;
  /**
   * What the launch is for (`LaunchKind`). A `server` launch keeps the exit its `egress` rotation
   * chose, so a scenario stays on one network; a new start (`start`, `login`, `cdp`) takes the next.
   */
  launchKind?: LaunchKind;
  /**
   * The server's own exit: the row it already chose, given back on a later launch, and the call
   * that tells it which row this launch chose (`ExitPlan`). A launch that chooses no exit (no
   * `egress` rotation, or a failure before the choice) never calls it.
   */
  exitPlan?: ExitPlan;
  cdp?: boolean;
}

/** A browser identity as the host knows it: its id and the environment that locates its files. */
export interface IdentityRef {
  id: string;
  env: NodeJS.ProcessEnv;
}

export interface Engine {
  id: EngineId;
  launch(request: LaunchRequest): Promise<LaunchedBrowser>;
  /**
   * Why this engine does not run a tool, checked before the call reaches (or launches) the
   * browser; undefined when it runs it. For the identity's engine, `identity` says which one.
   */
  refuse?(tool: string, identity?: IdentityRef): string | undefined;
  /** The engine flags `createEngine` got, so the host's defaults know an engine a flag picks. */
  flags?: EngineFlags;
}

/** True when the config asks for the browser the `chrome` engine launches. */
export function usesChromeEngine(config: McpConfig): boolean {
  const b = config.browser;
  return (
    b.browserName === "chromium" &&
    b.userDataDir !== undefined &&
    !b.isolated &&
    !b.cdpEndpoint &&
    !b.remoteEndpoint &&
    !config.extension &&
    !config.sharedBrowserContext
  );
}

/** What `profileLocked` and `profileInUse` read, replaced in tests. */
export interface ProfileLockReads {
  isLocked: (userDataDir: string) => boolean;
  waitForEnding: (userDataDir: string) => Promise<boolean>;
  find: (userDataDir: string) => ProfileChrome | undefined;
  platform: NodeJS.Platform;
  /** The pause between the five checks of the lock. */
  checkMs: number;
}

function lockReads(given: Partial<ProfileLockReads>): ProfileLockReads {
  return {
    isLocked: (dir) => upstream().tools.isProfileLocked(dir),
    waitForEnding: (dir) => waitForEndingChrome(dir),
    find: (dir) => findProfileChrome(dir),
    platform: process.platform,
    checkMs: 1000,
    ...given,
  };
}

/**
 * Whether the profile is still locked after five checks a second apart, as upstream checks; on
 * Windows, a Chrome that has already ended also gets the time it takes to go (`waitForEndingChrome`).
 */
export async function profileLocked(userDataDir: string, given: Partial<ProfileLockReads> = {}): Promise<boolean> {
  const reads = lockReads(given);
  for (let i = 0; i < 5; i++) {
    if (!reads.isLocked(userDataDir)) return false;
    await new Promise((r) => setTimeout(r, reads.checkMs));
  }
  if (await reads.waitForEnding(userDataDir)) return false;
  return reads.isLocked(userDataDir);
}

/** Upstream's launch errors, word for word, so a user sees the same message as before. */
function launchError(error: Error, config: McpConfig, userDataDir: string, channel: string | undefined): Error {
  const message = error.message;
  if (message.includes("Executable doesn't exist")) {
    const target = message.includes("ffmpeg")
      ? "ffmpeg"
      : (config.browser.launchOptions.channel ?? config.browser.browserName);
    const label = target === "ffmpeg" ? "FFmpeg" : `Browser "${target}"`;
    const command = config.skillMode
      ? `playwright-cli install-browser ${target}`
      : `npx @playwright/mcp install-browser ${target}`;
    const match = message.match(/Executable doesn't exist at ([^\r\n]+)/);
    const location = match ? `; expected executable at ${match[1]!.trim()}` : "";
    return new Error(`${label} is not installed${location}. Run \`${command}\` to install`);
  }
  if (message.includes("cannot open shared object file: No such file or directory")) {
    const name = channel ?? config.browser.browserName;
    return new Error(
      `Missing system dependencies required to run browser ${name}. Install them with: sudo npx playwright install-deps ${name}`,
    );
  }
  if (message.includes("ProcessSingleton") || message.includes("exitCode=21")) {
    return new Error(
      `Browser is already in use for ${userDataDir}, use --isolated to run multiple instances of the same browser`,
    );
  }
  return error;
}

/** For an identity, who holds the profile instead of upstream's generic "already in use". */
export function profileInUse(
  identity: IdentityRef | undefined,
  userDataDir: string,
  given: Partial<ProfileLockReads> = {},
): Error {
  if (!identity)
    return new Error(
      `Browser is already in use for ${userDataDir}, use --isolated to run multiple instances of the same browser`,
    );
  const reads = lockReads(given);
  const chrome = reads.find(userDataDir);
  if (chrome && !chrome.leaderAlive && reads.platform === "win32")
    return new Error(
      `browser identity "${identity.id}" is held by a Chrome that has ended and is still shutting down (pid ${chrome.pid}). Try again in a moment.`,
    );
  const who = chrome ? `a Chrome that turno-browser-mcp did not start (pid ${chrome.pid})` : "another Chrome";
  return new Error(
    `browser identity "${identity.id}" is in use by ${who}: a Chrome opened by hand on this profile, or a login from an older turno. ` +
      `Close it, then try again; \`${names().browser} doctor\` shows who holds each identity.`,
  );
}

/** What `systemLook` adds to a Chrome launch. */
interface SystemLook {
  /** Context options that leave Chrome's own media features (color scheme, motion, contrast). */
  contextOptions: Record<string, unknown>;
  /** `{ viewport: null }` when a headless Chrome lays its page out in its own window. */
  viewport: { viewport?: null };
  /** The headless display switches (`display.ts`). */
  args: string[];
}

/**
 * Chrome's own look of the computer, as plain Chrome shows it: no emulated color scheme or other
 * media feature (Playwright's defaults are a light scheme and no preferences, whatever the
 * system says), and in headless the primary display and Chrome's default window instead of the
 * fixed viewport. A viewport, a device or a media feature the user set (flag, environment or
 * config file) wins, and so do the user's own `--window-size` or `--screen-info`.
 */
export function systemLook(
  config: McpConfig,
  cliOptions: Record<string, unknown>,
  userArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  display = primaryDisplay,
): SystemLook {
  const out: SystemLook = { contextOptions: { ...SYSTEM_MEDIA }, viewport: {}, args: [] };
  const headless = config.browser.launchOptions.headless === true;
  if (!headless || config.browser.contextOptions?.viewport === null || userSetViewport(config, cliOptions, env))
    return out;
  out.viewport = { viewport: null };
  const own = (flag: string) => userArgs.some((a) => a === flag || a.startsWith(`${flag}=`));
  if (!own("--window-size") && !own("--screen-info")) out.args = headlessDisplayArgs(display());
  return out;
}

/** Whether the viewport (or a device, which brings one) is the user's, not upstream's headless default. */
function userSetViewport(config: McpConfig, cliOptions: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  if (cliOptions.viewportSize !== undefined || cliOptions.device !== undefined) return true;
  if (env.PLAYWRIGHT_MCP_VIEWPORT_SIZE || env.PLAYWRIGHT_MCP_DEVICE) return true;
  if (!config.configFile) return false;
  try {
    const file = JSON.parse(readFileSync(resolve(config.configFile), "utf8")) as {
      browser?: { contextOptions?: Record<string, unknown> };
    };
    return file.browser?.contextOptions?.viewport !== undefined;
  } catch {
    return false;
  }
}

/**
 * The installed Chrome on a persistent profile, launched by turno with the options upstream's
 * `createPersistentBrowser` uses: the resolved launch and context options, no signal handlers
 * of Playwright's own (the host's shutdown guard and upstream's exit watchdog close it), and
 * extensions allowed. It is bound like upstream's browser, so `playwright-cli` sees it too.
 *
 * For an identity it also takes the identity's runtime lock before Chrome starts,
 * records Chrome's PID and process group in it, gives it back when Chrome closes, and applies
 * identity.json: languages and locale as Chrome flags, the time zone in Chrome's environment
 * (`launchSettings`). With `backgroundThrottling` it omits the three anti-throttling
 * switches and turns off its focus emulation (`launchTuning`). Third-party storage partitioning,
 * stays on (`chrome-features.ts`).
 *
 * What a page reads about the screen and the user's preferences is Chrome's own, as in a person's
 * Chrome on this computer (`systemLook`): Playwright's emulated light color scheme and its other
 * media defaults are left off, and a headless Chrome gets the computer's primary display and the
 * window Chrome would open on it (`display.ts`) instead of the 1280x720 viewport.
 */
const chromeEngine: Engine = {
  id: "chrome",
  async launch({ config, clientInfo, cliOptions, title, identity, tuning, secret, cdp, launchKind, exitPlan }) {
    if (cdp) requireCdp(identity?.env ?? process.env);
    const userDataDir = config.browser.userDataDir;
    if (userDataDir === undefined) throw new Error("the chrome engine needs a profile directory");
    const { tools } = upstream();
    let tracesDir = resolve(tools.outputDir({ config, cwd: clientInfo.cwd }), "traces");
    const settings = identity ? readIdentitySettings(identity.id, identity.env) : undefined;
    // The user agent the defaults resolved (`defaults.ts`): identity.json's choice, or coherent
    // in a headless Chrome. A default one that cannot be applied (this Chrome's client hints
    // could not be read, or the launch check failed) is dropped with a note on stderr, never fatal.
    const tunedUserAgent = tuning ? tuning.userAgent : settings?.userAgent === "coherent" ? "coherent" : undefined;
    // identity.json `shape`: read every launch, so editing the profile changes the next launch; a
    // wrong profile stops the launch here, before the lock or Chrome.
    const shapeProfile = settings?.shape ? readShapeProfile(settings.shape, identity!.env) : undefined;
    const shape = applyShape(shapeProfile, tunedUserAgent);
    const userAgent = shape.userAgent;
    // `window` decides headless or a window; `locale` and `humanize` reach the launch's own settings.
    if (shape.headless !== undefined) {
      const lo = config.browser.launchOptions;
      config = { ...config, browser: { ...config.browser, launchOptions: { ...lo, headless: shape.headless } } };
    }
    const shapeLocale = shape.locale;
    if (shape.humanize !== undefined && tuning)
      tuning = { ...tuning, humanize: { ...tuning.humanize, level: shape.humanize as HumanizeLevel } };
    // A tuning built by a caller may carry no humanize (a partial object in a test, a flag-only
    // launch): the level is then the launch's own, and nothing here reads through it.
    const humanizeLevel = tuning?.humanize?.level;
    // The profile's switches join the server's own, so every list below reads them once.
    if (shape.args.length) {
      const lo = config.browser.launchOptions;
      const args = [...((lo.args as string[] | undefined) ?? []), ...shape.args];
      config = { ...config, browser: { ...config.browser, launchOptions: { ...lo, args } } };
      // A warning, not a restriction: every allowed switch is named once, on stderr.
      for (const arg of shape.args)
        process.stderr.write(`turno-browser-mcp: shape.profile extraArgs added ${arg.split("=", 1)[0]}\n`);
    }
    if (shape.customUserAgent !== undefined) {
      const lo = config.browser.launchOptions;
      if (lo.userAgent !== undefined || (lo.args as string[] | undefined)?.some((a) => a.startsWith("--user-agent=")))
        throw new Error(
          'shape.profile userAgent { "custom" } and a user agent of the server\'s own are both set: keep one',
        );
      config = {
        ...config,
        browser: { ...config.browser, launchOptions: { ...lo, userAgent: shape.customUserAgent } },
      };
    }
    // An identity whose profile has no identity.json gets the defaults too.
    const base = settings ?? (identity ? { created: "", updated: "" } : undefined);
    const byDefault = tuning?.userAgent === "coherent" && settings?.userAgent !== "coherent";
    // Proxy credentials and the coherent user agent are settled before the lock: a missing
    // secret or an unknown Chrome version stops here, with nothing to undo. The proxy is
    // resolved once, and its failure is never the user agent's to drop.
    const proxied = base
      ? await chromeProxy(base, config, identity!.env, secret ?? (() => {}), identity!.id, launchKind, exitPlan)
      : undefined;
    const dropped = (error: unknown) =>
      process.stderr.write(
        `turno-browser-mcp: ${(error as Error).message.split("\n")[0]}; launching without the default coherent user agent\n`,
      );
    let network =
      proxied && base
        ? await chromeUserAgent(proxied, { ...base, userAgent }, config, identity!.env, { byDefault }).catch(
            (error: unknown) => {
              if (!byDefault) throw error;
              dropped(error);
              return proxied;
            },
          )
        : proxied;
    const held = identity ? acquireRuntimeLock(identity.id, identity.env, { holder: cdp ? "cdp" : "mcp" }) : undefined;
    let context: BrowserContext;
    let browser: Browser;
    let devtools: LaunchedBrowser["cdp"];
    try {
      if (await profileLocked(userDataDir)) throw profileInUse(identity, userDataDir);
      const ignore = config.browser.launchOptions.ignoreDefaultArgs;
      const userArgs = (config.browser.launchOptions.args as string[] | undefined) ?? [];
      const applied = launchSettings(
        settings,
        userArgs,
        systemTimezone(),
        config.browser.contextOptions,
        identity ? (shapeLocale ?? tuning?.locale) : undefined,
      );
      const look = systemLook(config, cliOptions, userArgs);
      const server = flagValues(userArgs, "--proxy-server").at(-1);
      const proxy =
        network?.proxy ??
        (config.browser.launchOptions.proxy as ExitProxy | undefined) ??
        (server ? { server } : undefined);
      const geo = identity
        ? await launchGeolocation(identity, settings?.geolocation, proxy, settings?.permissions)
        : { permissions: settings?.permissions };
      const tuned = launchTuning(tuning ?? { backgroundThrottling: false });
      // Chrome's third-party storage partitioning stays on, as in a person's Chrome (`chrome-features.ts`).
      // The low-resource preset's features go in the same list: Chrome reads only the last one.
      const chromium = config.browser.browserName === "chromium";
      const extraFeatures = tuning?.disabledFeatures ?? [];
      const partitioning =
        chromium && ignore !== true
          ? storagePartitioningArgs(extraFeatures)
          : chromium && extraFeatures.length
            ? { ignoreDefaultArgs: [], args: [`--disable-features=${extraFeatures.join(",")}`] }
            : undefined;
      const launchOptions = {
        tracesDir,
        ...config.browser.launchOptions,
        ...look.contextOptions,
        ...tuned.contextOptions,
        ...config.browser.contextOptions,
        ...look.viewport,
        args: [
          ...(partitioning?.args ?? []),
          ...(chromium && ignore !== true ? tuned.args.filter((flag) => !ignore || !ignore.includes(flag)) : []),
          ...userArgs,
          ...look.args,
          ...applied.args,
          ...(network?.args ?? []),
          // Chrome's session restore keeps session cookies across restarts (`session-cookies.ts`).
          ...sessionCookieArgs(settings),
          // The side panel's extension and the person's own load over the protocol (`extensions.ts`).
          ...(tuning?.sidePanel || extensionsToLoad(settings).length ? [SIDE_PANEL_SWITCH] : []),
        ],
        ...(applied.timezoneId ? { timezoneId: applied.timezoneId } : {}),
        ...(network?.proxy ? { proxy: network.proxy } : {}),
        ...(geo.coordinates ? { geolocation: geo.coordinates } : {}),
        handleSIGINT: false,
        handleSIGTERM: false,
        // Windows needs its USERPROFILE fixed (`chromeEnv`); elsewhere Chrome gets this process's
        // environment, as before, plus the identity's time zone and locale.
        ...(process.platform === "win32" || applied.env ? { env: { ...chromeEnv(process.env), ...applied.env } } : {}),
        ignoreDefaultArgs:
          ignore === true
            ? true
            : [
                "--disable-extensions",
                ...droppedChromeDefaults(),
                ...(partitioning?.ignoreDefaultArgs ?? []),
                ...(keychainArgs(settings).ignoreDefaultArgs ?? []),
                ...(Array.isArray(ignore) ? ignore : []),
              ],
      };
      // A line about the window color goes to the log once, though a failed user agent check opens twice.
      const colorNotes = new Set<string>();
      let windowShown: number | undefined;
      const open = async (options: typeof launchOptions) => {
        // Chrome rewrites its preferences when it exits; Firefox and WebKit have none of these.
        if (config.browser.browserName === "chromium") {
          // With the identity's color on the window, in its own profile folder only (`window-color.ts`).
          const color: WindowColorOutcome = { notes: [] };
          quietPasswordServices(
            userDataDir,
            identity &&
              // This is the Chrome turno launches, whatever engine identity.json names (`--engine chrome`).
              identityWindowColor(
                identity.id,
                identity.env,
                { windowColor: settings?.windowColor },
                userDataDir,
                options,
                color,
              ),
          );
          windowShown = color.shown;
          for (const note of color.notes) {
            if (colorNotes.has(note)) continue;
            colorNotes.add(note);
            process.stderr.write(`turno-browser-mcp: ${note}\n`);
          }
        }
        try {
          // Every launch, the one after a failed user agent check too: session restore brings back
          // the session cookies, without the last session's tabs (`session-cookies.ts`).
          return await launchWithoutLastSessionTabs(userDataDir, settings, identity?.id, () =>
            launchConfigured(config.browser.browserName, userDataDir, undefined, options),
          );
        } catch (err) {
          throw launchError(err as Error, config, userDataDir, options.channel as string | undefined);
        }
      };
      tracesDir = resolve(launchOptions.tracesDir ?? tracesDir);
      context = await open(launchOptions);
      browser = context.browser() as Browser;
      // What this launch used, for browser_shape: the settled shape and the exit the rotation chose.
      if (identity)
        writeLaunchRecord(
          identity.id,
          {
            at: new Date().toISOString(),
            engine: "chrome",
            exit: network?.exit,
            ...(settings?.egress
              ? {
                  egress: {
                    rotation: settings.egress.rotation,
                    rows: settings.egress.rows,
                    ...(network?.exit ? { used: network.exit } : {}),
                  },
                }
              : {}),
            ...(shapeProfile || settings?.shape
              ? {
                  shape: describeShape({
                    name: shapeProfile?.name,
                    userAgent: shape.userAgent,
                    customUserAgent: shape.customUserAgent,
                    engine: "chrome",
                    headless: config.browser.launchOptions.headless === true,
                    locale: shapeLocale,
                    humanize: shape.humanize,
                  }),
                }
              : {}),
          },
          identity.env,
        );
      let pinned: ReturnType<typeof pinUserAgent> | undefined;
      try {
        pinned = network?.pin ? pinUserAgent(context, network.pin) : undefined;
        if (network?.verify) await verifyCoherence(context, browser.version(), network.verify, pinned);
      } catch (err) {
        await browser.close().catch(() => {});
        if (!byDefault) throw err;
        // The default coherent user agent did not check out on this Chrome: launch as it is.
        dropped(err);
        network = proxied;
        pinned = undefined;
        const userAgentArgs = new Set(launchOptions.args.filter((a) => a.startsWith("--user-agent=")));
        context = await open({ ...launchOptions, args: launchOptions.args.filter((a) => !userAgentArgs.has(a)) });
        browser = context.browser() as Browser;
      }
      // With the setting off: which sign-ins end with Chrome, for show and status.
      if (identity && settings?.keepSessionCookies !== true)
        watchSessionCookies(context, identity.id, identity.env, () =>
          identitySignInHosts(identity.id, identity.env, readIdentitySettings(identity.id, identity.env)),
        );
      // Without the bar Chrome puts on its first tab for the launch switches (`startup-tab.ts`).
      await replaceStartupTab(context);
      // On macOS, the Dock tile in the color the window shows, when it is turno's (`dock-tile.ts`).
      // A headless Chrome has no window and no tile.
      if (windowShown !== undefined && launchOptions.headless !== true)
        await setDockTile(
          () => browser.newBrowserCDPSession(),
          windowShown & 0xffffff,
          (l) => process.stderr.write(`turno-browser-mcp: ${l}\n`),
        );
      try {
        // Before any page of the agent's asks: a prompt in a window waits for a person.
        await applyPermissions(context, geo.permissions);
        if (cdp) {
          devtools = {
            ...(pinned ? { pin: pinned.ready } : {}),
            restorePermissions: () => applyPermissions(context, geo.permissions),
          };
        }
        // A folder changed since it was set still loads as it is; the log says so.
        if (identity)
          try {
            for (const e of extensionReport(identity.id, identity.env, extensionsToLoad(settings)))
              if (e.warn) process.stderr.write(`turno-browser-mcp: extension ${e.text}\n`);
          } catch (err) {
            process.stderr.write(`turno-browser-mcp: the extension report failed: ${(err as Error).message}\n`);
          }
        await loadExtensions(context, extensionsToLoad(settings));
      } catch (err) {
        await browser.close().catch(() => {});
        throw err;
      }
      try {
        await browser.bind(title, { workspaceDir: clientInfo.cwd });
      } catch (err) {
        await browser.close().catch(() => {});
        throw err;
      }
    } catch (err) {
      held?.release();
      throw err;
    }
    let closing = false;
    // The hosts with cookies that end with this Chrome, for show and status (`session-cookies.ts`).
    const noteClose = () =>
      identity && settings?.keepSessionCookies !== true
        ? noteSessionCookies(context, identity.id, identity.env, () =>
            identitySignInHosts(identity.id, identity.env, readIdentitySettings(identity.id, identity.env)),
          )
        : Promise.resolve();
    const ms = cdp ? undefined : idleMs(config);
    let idleTimer: IdleTimer | undefined;
    if (ms) {
      const timer = new IdleTimer(ms, () => {
        closing = true;
        void noteClose().finally(() => browser.close().catch(() => {}));
      });
      browser.once("disconnected", () => timer.dispose());
      idleTimer = timer;
    }
    const pid = startedChromePid(userDataDir);
    if (held) {
      // Playwright starts Chrome as the leader of its own process group; ps confirms it.
      // Windows has no process groups: the pid stands for the tree taskkill ends.
      const pgid =
        pid !== undefined
          ? process.platform === "win32"
            ? pid
            : (findProfileChrome(userDataDir)?.pgid ?? pid)
          : undefined;
      held.update({ ...(pid !== undefined ? { chromePid: pid } : {}), ...(pgid !== undefined ? { pgid } : {}) });
      browser.once("disconnected", () => held.release());
    }
    return {
      engine: "chrome",
      tracesDir,
      context,
      ...(pid !== undefined ? { pid } : {}),
      ...(network?.proxy ? { proxy: network.proxy } : {}),
      ...(network?.exit ? { exit: network.exit } : {}),
      ...(humanizeLevel ? { humanizeLevel } : {}),
      ...(devtools ? { cdp: devtools } : {}),
      ...(idleTimer ? { idleTimer } : {}),
      isOpen: () => !closing && browser.isConnected(),
      async close() {
        closing = true;
        idleTimer?.dispose();
        if (browser.isConnected()) await noteClose();
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
        held?.release();
      },
    };
  },
};

/**
 * Every mode turno does not launch itself goes through upstream's `createBrowserWithInfo`,
 * with the session handling of upstream's MCP program (`program.ts`): sessions share one
 * browser for `--shared-browser-context` and `--isolated`, and the last one to leave closes it.
 */
function createUpstreamEngine(): Engine {
  type Info = Awaited<ReturnType<ReturnType<typeof upstream>["tools"]["createBrowserWithInfo"]>>;
  let shared: { promise: Promise<Info>; clients: number } | undefined;
  return {
    id: "upstream",
    async launch({ config, clientInfo, cliOptions, title, tuning }) {
      const { tools } = upstream();
      const browserConfig = config.browser;
      const options = browserConfig.launchOptions;
      const ignore = options.ignoreDefaultArgs;
      if (browserConfig.browserName === "chromium" && ignore !== true) {
        const tuned = launchTuning(tuning ?? { backgroundThrottling: false });
        const launchOptions = {
          ...options,
          args: [
            ...tuned.args.filter((flag) => !ignore || !ignore.includes(flag)),
            ...((options.args as string[] | undefined) ?? []),
          ],
          ignoreDefaultArgs: [...droppedChromeDefaults(), ...(ignore || [])],
        };
        config = { ...config, browser: { ...browserConfig, launchOptions } };
      }
      const useShared = config.sharedBrowserContext || config.browser.isolated;
      const start = () =>
        tools.createBrowserWithInfo(config, clientInfo, cliOptions, {
          title: useShared ? clientInfo.clientName : title,
          workspaceDir: clientInfo.cwd,
        });
      // Each browser owns its client count. A late close must not release its replacement.
      if (useShared && !shared) {
        const group = { promise: start(), clients: 0 };
        shared = group;
        const forget = () => {
          if (shared === group) shared = undefined;
        };
        void group.promise.then((info) => info.browser.once("disconnected", forget), forget);
      }
      const group = useShared ? shared : undefined;
      if (group) group.clients++;
      const release = () => {
        if (group && --group.clients) return false;
        if (shared === group) shared = undefined;
        return true;
      };
      let info: Info | undefined;
      let context: BrowserContext;
      try {
        info = await (group?.promise ?? start());
        const browser = info.browser;
        context = config.browser.isolated
          ? await browser.newContext(config.browser.contextOptions)
          : (browser.contexts()[0] ?? (await browser.newContext(config.browser.contextOptions)));
      } catch (error) {
        if (release()) await info?.browser.close().catch(() => {});
        throw error;
      }
      const { browser, idleTimer } = info;
      let closed = false;
      return {
        engine: "upstream",
        context,
        isOpen: () => !closed && browser.isConnected(),
        ...(idleTimer ? { idleTimer } : {}),
        async close() {
          if (closed) return;
          closed = true;
          const last = release();
          if (last || config.browser.isolated) await context.close().catch(() => {});
          if (last) await browser.close().catch(() => {});
        },
      };
    },
  };
}

/** The engine for this config. */
export function selectEngine(config: McpConfig, fallback: Engine): Engine {
  return usesChromeEngine(config) ? chromeEngine : fallback;
}

/** The `turno-browser-mcp` flags that pick an engine; each wins over identity.json. */
export interface EngineFlags {
  engine?: "chrome" | "lightpanda" | "camoufox" | "webkit";
  /** An attach target (`parseAttachTarget`). */
  attach?: string;
  /** `--browser` or `--executable-path` was given: identity.json `browser` is not applied. */
  browserFromFlags?: boolean;
}

/** The engine one launch uses, before the config decides between `chrome` and `upstream`. */
export type EngineChoice =
  | { kind: "default" }
  | { kind: "lightpanda" }
  | { kind: "camoufox" }
  | { kind: "webkit" }
  | { kind: "attach"; target: AttachTarget };

/**
 * Flags first, then identity.json. A flag of either kind replaces both keys of identity.json:
 * `--engine chrome` turns an identity's attach or read mode off for that server.
 */
export function engineChoice(
  flags: EngineFlags,
  settings: Pick<IdentitySettings, "engine" | "attach"> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EngineChoice {
  const fromFlags = flags.engine !== undefined || flags.attach !== undefined;
  const engine =
    (fromFlags ? flags.engine : settings?.engine) ?? (!fromFlags && webkitOptIn(env) ? "webkit" : undefined);
  const attach = fromFlags ? flags.attach : settings?.attach;
  if (attach !== undefined) {
    if (engine === "webkit") throw new Error(WEBKIT_ATTACH);
    if (engine === "lightpanda" || engine === "camoufox")
      throw new Error(`attach and the ${engine} engine do not go together: pick one`);
    const target = parseAttachTarget(attach);
    if ("error" in target) throw new Error(target.error);
    return { kind: "attach", target };
  }
  if (engine === "lightpanda") return { kind: "lightpanda" };
  if (engine === "webkit") return { kind: "webkit" };
  return engine === "camoufox" ? { kind: "camoufox" } : { kind: "default" };
}

/**
 * The host's engine: at every launch it reads the identity's settings and the flags, and hands
 * the launch to `lightpanda`, `attach`, or the engine the config selects.
 */
/**
 * Why an engine cannot run with these settings, if it cannot: attach mode keeps one agent's tabs
 * apart from the user's, not several sessions apart from each other.
 */
export function tuningClash(engine: string, tuning: Pick<Tuning, "sharing">): string | undefined {
  if (engine === "attach" && tuning.sharing === "tabs")
    return '"sharing": "tabs" does not go with attach mode: in your own Chrome turno keeps one agent\'s tabs apart from yours, not several sessions apart. Turn one off (--sharing session, or --attach "")';
  return undefined;
}

/**
 * Read mode has no layout for human-like input to move over, so it runs with humanize off. An
 * identity's humanize is meant for its Chrome, and a flag that picks read mode for one server
 * should not make every call of that server fail: the host says once that humanize is off.
 * Undefined when there is nothing to say (another engine, or humanize off or `auto`).
 */
export function readModeHumanizeNote(engine: string, humanize: Pick<Tuning["humanize"], "level">): string | undefined {
  if (engine !== "lightpanda" || humanize.level === "off" || humanize.level === "auto") return undefined;
  return `humanize "${humanize.level}" is off in read mode: Lightpanda lays out no page, so there is no pointer path or scroll to play. It applies again on the Chrome engine.`;
}

/**
 * The config with identity.json `browser` applied, for the chrome engine. Precedence: a server's
 * `--browser` or `--executable-path` (and an executable path from the environment or a config
 * file), then identity.json `browser`, then Google Chrome. Throws `BrowserNotFound` when the
 * identity's browser is not installed: turno never opens the profile in another browser on its
 * own.
 */
export function withIdentityBrowser(
  config: McpConfig,
  settings: Pick<IdentitySettings, "browser"> | undefined,
  flags: Pick<EngineFlags, "browserFromFlags">,
  resolve: (choice: string) => ResolvedBrowser = (choice) => resolveBrowser(choice, { command: names().browser }),
  platform: NodeJS.Platform = process.platform,
): McpConfig {
  const choice = settings?.browser;
  const lo = config.browser.launchOptions;
  if (flags.browserFromFlags || lo.executablePath !== undefined) return config;
  if (choice === undefined) {
    // Google Chrome, also where its channel does not look (`unpinnedBrowserLaunch`).
    if (lo.channel !== undefined && lo.channel !== "chrome") return config;
    let launch: ResolvedBrowser["launch"];
    try {
      launch = resolve("chrome").launch;
    } catch {
      return config;
    }
    if (!("executablePath" in launch)) return config;
    const { channel: _channel, ...rest } = lo;
    return { ...config, browser: { ...config.browser, launchOptions: { ...rest, ...launch } } };
  }
  const { launch } = resolve(choice);
  const { channel: _channel, ...rest } = lo;
  const launchOptions: McpConfig["browser"]["launchOptions"] = { ...rest, ...launch };
  if (isChromeForTestingOnLinux(choice, platform)) launchOptions.chromiumSandbox = false;
  return { ...config, browser: { ...config.browser, launchOptions } };
}

/** Whether an engine goes out through an `egress` exit: a new engine must say so here. */
const CARRIES_EXIT: Record<EngineId, boolean> = {
  chrome: true,
  camoufox: true,
  upstream: false,
  lightpanda: false,
  attach: false,
  webkit: false,
};

/**
 * Throws when a launch that must keep a server's exit (`ExitPlan.pinned`) would run on an engine
 * that carries no exit. Only the chrome and camoufox engines go out through an exit: a server whose
 * identity moved to another engine would open a browser that goes out directly.
 */
export function refusePinnedOn(engine: EngineId, plan: ExitPlan | undefined, identity: IdentityRef | undefined): void {
  const pinned = plan?.pinned;
  if (pinned === undefined || CARRIES_EXIT[engine]) return;
  throw new Error(
    `exit "${pinned}", which this server of "${identity?.id ?? "no identity"}" went out through, cannot be carried by engine "${engine}": stop the server and start it again`,
  );
}

export function createEngine(
  config: McpConfig,
  flags: EngineFlags = {},
  fallback?: Engine,
  privateNetwork?: PrivateNetwork,
): Engine {
  const base = selectEngine(config, fallback ?? createUpstreamEngine());
  const lightpanda = createLightpandaEngine();
  const camoufox = createCamoufoxEngine();
  const webkit = createWebKitEngine();
  const choose = (identity?: IdentityRef): Engine => {
    const settings = identity ? readIdentitySettings(identity.id, identity.env) : undefined;
    const choice = engineChoice(flags, settings, identity?.env);
    if (choice.kind === "lightpanda") return lightpanda;
    if (choice.kind === "camoufox") return camoufox;
    if (choice.kind === "webkit") return webkit;
    if (choice.kind === "attach") return createAttachEngine(choice.target);
    return base;
  };
  return {
    id: base.id,
    flags,
    launch: async (request) => {
      const engine = choose(request.identity);
      const identity = request.identity;
      refusePinnedOn(engine.id, request.exitPlan, identity);
      if (identity)
        reportProfilePermissions(
          identity.id,
          identity.env,
          engine.id === "camoufox" ? camoufoxProfileDir(identity.id, identity.env) : undefined,
        );
      if (request.cdp && engine.id !== "chrome") throw new Error("A CDP endpoint needs a managed Chrome identity.");
      const settings = request.identity ? readIdentitySettings(request.identity.id, request.identity.env) : undefined;
      if (privateNetwork) {
        if (engine.id !== "chrome" && engine.id !== "upstream")
          throw new Error("--block-private needs a Chrome instance launched by this server");
        if (settings?.proxy || settings?.egress)
          throw new Error("--block-private cannot be combined with an identity proxy or an egress rotation");
        request = { ...request, config: withPrivateNetwork(request.config, privateNetwork) };
      }
      if (engine.id === "webkit") {
        if (
          settings?.policy?.allowedDomains ||
          request.config.network?.allowedOrigins ||
          request.config.network?.blockedOrigins
        )
          throw new Error("The WebKit engine does not support domain policies.");
        if (settings?.pace) throw new Error("The WebKit engine does not support identity pacing.");
        if (settings?.proxy || request.config.browser.launchOptions.proxy)
          throw new Error("The WebKit engine does not support a configured proxy.");
      }
      const record = settings?.record;
      // A flag can pick an engine that identity.json's other keys do not go with: refused here,
      // before anything starts.
      const clash =
        (request.tuning ? tuningClash(engine.id, request.tuning) : undefined) ??
        (record ? recordEngineClash(engine.id, record) : undefined) ??
        (settings ? networkEngineClash(engine.id, settings) : undefined) ??
        capsEngineClash(engine.id, request.config.capabilities) ??
        policyEngineClash(engine.id, settings?.policy) ??
        permissionsEngineClash(engine.id, settings?.permissions) ??
        extensionsEngineClash(engine.id, extensionsToLoad(settings)) ??
        geolocationEngineClash(engine.id, settings?.geolocation) ??
        componentUpdatesEngineClash(engine.id, settings?.componentUpdates);
      if (clash) throw new Error(clash);
      if (engine.id === "chrome") {
        const config = withIdentityBrowser(request.config, settings, flags);
        if (request.cdp && config.browser.launchOptions.chromiumSandbox !== true)
          throw new Error("A CDP endpoint needs Chrome to run with its sandbox enabled.");
        const launched = await engine.launch({ ...request, config });
        launched.browser = launchedBrowser(config.browser.launchOptions);
        return launched;
      }
      const launched = await engine.launch(request);
      // Kept as the person set it, and said at each start that went through (after every refusal
      // of the engine and of this host): WebKit has nothing to keep it in.
      const noEffect = keepSessionCookiesNoEffect(engine.id, settings);
      if (noEffect) process.stderr.write(`turno-browser-mcp: ${noEffect}\n`);
      return launched;
    },
    refuse(tool, identity) {
      let engine: Engine;
      try {
        engine = choose(identity);
      } catch {
        return undefined; // the launch reports a bad identity.json or flag
      }
      const settings = identity ? readIdentitySettings(identity.id, identity.env) : undefined;
      return engine.refuse?.(tool, identity) ?? geolocationToolRefusal(tool, identity?.id ?? "", settings?.geolocation);
    },
  };
}
