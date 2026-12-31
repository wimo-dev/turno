import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserContext, Page } from "patchright-core";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, browserPaths as paths, replaceFileSync } from "turno-core/paths";
import { findBrowser, readVersion } from "./browsers.js";
import { launchChromeFor } from "./chrome-launch.js";
import { findChrome } from "./doctor.js";
import {
  CHROME_PROXY_ARGS,
  type ExpectedIdentity,
  type ObservedIdentity,
  OBSERVE_SCRIPT,
  type ResolvedProxy,
  coherenceProblems,
  componentUpdateArgs,
  majorOf,
  reducedUserAgent,
  resolveProxy,
} from "./network.js";
import { type ExitPlan, type LaunchKind, resolveEgressProxy } from "./exits.js";
import { type IdentitySettings, acceptLanguages, chromeEnv } from "./settings.js";
import type { McpConfig } from "./upstream.js";

/**
 * How the chrome engine applies identity.json `proxy` and `userAgent` (`network.ts`). Both are
 * settled before Chrome starts: a missing secret or an unknown Chrome version stops the launch
 * with nothing to undo.
 *
 * `userAgent: "coherent"` changes nothing in a headed Chrome, which already presents itself
 * as it is; the launch check still runs. A headless Chrome says HeadlessChrome, so it gets two
 * things, measured with Chrome 157:
 *
 * - the `--user-agent` switch with the headed string for the same version and OS, which every
 *   request, popup and worker carries from the start; on its own it blanks the client hints'
 *   high entropy values (full version list, architecture, platform version), which a real
 *   Chrome never does;
 * - so each page also gets those values back through `Emulation.setUserAgentOverride`, with
 *   the metadata this same Chrome reports when nothing overrides it, read once per Chrome
 *   version by a short headless launch on a throwaway profile and kept in the state folder.
 *   Dedicated workers take them from their page.
 *
 * A tab a tool opens gets them before its first navigation. A popup a page opens gets them as
 * soon as it exists, which can be after its first document loaded: that document reads blank
 * high entropy values (the user agent string is right there too).
 */

export interface ChromeNetwork {
  /** The named exit the proxy is (`egress` rotation), for the launch note and `browser_shape`. */
  exit?: string;
  /** Chrome switches to add. */
  args: string[];
  /** Playwright's `proxy` launch option, credentials included. */
  proxy?: ResolvedProxy;
  /** With `userAgent`, what the launch check expects the page to read. */
  verify?: ExpectedIdentity;
  /** With `userAgent` in a headless Chrome: the string and metadata each page gets. */
  pin?: UserAgentPin;
}

/** The client hints metadata of `Emulation.setUserAgentOverride`, as this Chrome reports it. */
interface UserAgentMetadata {
  brands: { brand: string; version: string }[];
  fullVersionList: { brand: string; version: string }[];
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
}

export interface UserAgentPin {
  userAgent: string;
  metadata: UserAgentMetadata;
}

/** Where the launch check and the metadata reading load their page: answered by a route, so nothing reaches the network. */
const CHECK_URL = "https://turno-check.invalid/";

const READ_METADATA = `(async () => {
  const d = navigator.userAgentData;
  const h = await d.getHighEntropyValues(["fullVersionList", "platformVersion", "architecture", "model", "bitness", "wow64"]);
  return { brands: d.brands.map((b) => ({ brand: b.brand, version: b.version })), fullVersionList: h.fullVersionList.map((b) => ({ brand: b.brand, version: b.version })),
    platform: d.platform, platformVersion: h.platformVersion, architecture: h.architecture, model: h.model || "", mobile: d.mobile, bitness: h.bitness, wow64: !!h.wow64 };
})()`;

/**
 * The client hints metadata this Chrome reports with nothing overriding it: read by a short
 * headless launch (no switch, throwaway profile, a routed page) and kept per Chrome version.
 */
function metadataFile(env: NodeJS.ProcessEnv, version: string): string {
  return join(
    paths(env).state,
    "browser",
    "chrome-ua",
    `${version.replace(/[^\w.-]/g, "_")}-${process.platform}-${process.arch}.json`,
  );
}

/**
 * The metadata already read for this Chrome version; undefined when it was not read yet, or when
 * the file does not name this version, so it is read again and replaced.
 */
function cachedMetadata(env: NodeJS.ProcessEnv, version: string): UserAgentMetadata | undefined {
  try {
    const cached = JSON.parse(readFileSync(metadataFile(env, version), "utf8")) as UserAgentMetadata;
    if (cached.architecture && cached.fullVersionList?.some((b) => b.version === version)) return cached;
  } catch {
    /* not read yet */
  }
  return undefined;
}

/**
 * A read that failed for the default user agent, per Chrome: the next launch of this server
 * starts without it instead of paying the read again. An explicit setting reads again each time.
 */
const failedReads = new Map<string, Error>();

/**
 * Reads and keeps this Chrome's client hints metadata, so the next headless launch does not read
 * it first (`turno-browser login` calls it once the person is done). Best effort: false when
 * Chrome could not be read.
 */
export async function readChromeMetadata(config: McpConfig, env: NodeJS.ProcessEnv): Promise<boolean> {
  const version = chromeVersion(config, env);
  if (version === undefined) return false;
  return realMetadata(config, env, version).then(
    () => true,
    () => false,
  );
}

async function realMetadata(
  config: McpConfig,
  env: NodeJS.ProcessEnv,
  version: string,
  remember = false,
): Promise<UserAgentMetadata> {
  const file = metadataFile(env, version);
  const cached = cachedMetadata(env, version);
  if (cached) return cached;
  const lo = config.browser.launchOptions;
  const key = `${typeof lo.executablePath === "string" ? lo.executablePath : (lo.channel ?? "chrome")} ${version}`;
  const failed = remember ? failedReads.get(key) : undefined;
  if (failed) throw failed;
  try {
    const metadata = keep(file, await readMetadata(config));
    failedReads.delete(key);
    return metadata;
  } catch (error) {
    const why = (error as Error).message.split("\n")[0]!.replace(/^userAgent "coherent": /, "");
    const read = new Error(
      `userAgent "coherent": reading this Chrome's client hints failed (${why})${remember ? "; a restart of the server reads them again" : ""}`,
      { cause: error },
    );
    if (remember) failedReads.set(key, read);
    throw read;
  }
}

/** Keeps what was read, best effort: a state folder that cannot take it costs the next launch a read. */
function keep(file: string, metadata: UserAgentMetadata): UserAgentMetadata {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
    // Through a rename: another server reading the file sees the whole of it or nothing.
    writeFileSync(tmp, `${JSON.stringify(metadata, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
    replaceFileSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* no folder to leave it in */
    }
  }
  return metadata;
}

async function readMetadata(config: McpConfig): Promise<UserAgentMetadata> {
  const lo = config.browser.launchOptions;
  const browser = await launchChromeFor(lo, {
    ...(typeof lo.executablePath === "string"
      ? { executablePath: lo.executablePath }
      : { channel: lo.channel ?? "chrome" }),
    headless: true,
    timeout: 20_000,
    ...(process.platform === "win32" ? { env: chromeEnv(process.env) } : {}),
  });
  let metadata: UserAgentMetadata;
  try {
    const page = await browser.newPage();
    await page.route(CHECK_URL, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<title>turno</title>" }),
    );
    await page.goto(CHECK_URL, { timeout: 15_000 });
    metadata = (await page.evaluate(READ_METADATA)) as UserAgentMetadata;
  } finally {
    await browser.close().catch(() => {});
  }
  if (!metadata.fullVersionList.length || !metadata.architecture)
    throw new Error(
      'userAgent "coherent": this Chrome reports no client hints metadata, so turno cannot present it coherently headless',
    );
  return metadata;
}

const hasArg = (args: readonly string[], flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));

/** The installed Chrome's version, for the user agent string a headless Chrome needs. */
function chromeVersion(config: McpConfig, env: NodeJS.ProcessEnv): string | undefined {
  const exe = config.browser.launchOptions.executablePath;
  if (typeof exe === "string") return readVersion(exe);
  const channel = config.browser.launchOptions.channel ?? "chrome";
  if (channel === "chrome-for-testing") return findBrowser("chrome-for-testing", env)?.version;
  return channel === "chrome" ? findChrome(env)?.version : undefined;
}

/** Proxy and user agent together; the engine resolves them apart (`engine.ts`), so this is for tests. */
export async function chromeNetwork(
  settings: IdentitySettings,
  config: McpConfig,
  env: NodeJS.ProcessEnv,
  secret: (value: string, label: string) => void,
): Promise<ChromeNetwork> {
  return chromeUserAgent(await chromeProxy(settings, config, env, secret), settings, config, env);
}

/** identity.json's proxy, with its credentials read once, and Chrome's component downloads. */
export async function chromeProxy(
  settings: IdentitySettings,
  config: McpConfig,
  env: NodeJS.ProcessEnv,
  secret: (value: string, label: string) => void,
  id?: string,
  launchKind: LaunchKind = "server",
  exitPlan: ExitPlan = {},
): Promise<ChromeNetwork> {
  const out: ChromeNetwork = { args: [] };
  const userArgs = (config.browser.launchOptions.args as string[] | undefined) ?? [];
  // An egress rotation chooses one named exit per launch and outranks the single `proxy`. A new
  // start takes the next exit and a server's later browser keeps its own (`LaunchKind`, `ExitPlan`).
  // A server that already went out through an exit keeps asking the rotation for it, so a pinned row
  // whose identity lost `egress` fails loud instead of going out through `proxy` or directly.
  if (settings.egress || exitPlan.pinned !== undefined) {
    if (!id) throw new Error("identity.json egress needs the identity to choose an exit for this launch");
    if (settings.egress && (config.browser.launchOptions.proxy !== undefined || hasArg(userArgs, "--proxy-server")))
      throw new Error(
        "identity.json egress and a proxy of the server's own (--proxy-server, or the config's launchOptions.proxy) are both set: keep one",
      );
    const chosen = await resolveEgressProxy(id, settings.proxy, settings.egress, env, secret, launchKind, exitPlan);
    if (!chosen) throw new Error('identity.json egress has no row to use: add one with "turno-browser exits add"');
    out.proxy = chosen.proxy;
    out.exit = chosen.row;
    out.args.push(...CHROME_PROXY_ARGS.filter((a) => !hasArg(userArgs, a.split("=")[0]!)));
  } else if (settings.proxy) {
    if (config.browser.launchOptions.proxy !== undefined || hasArg(userArgs, "--proxy-server"))
      throw new Error(
        "identity.json proxy and a proxy of the server's own (--proxy-server, or the config's launchOptions.proxy) are both set: keep one",
      );
    out.proxy = await resolveProxy(settings.proxy, env, secret);
    out.args.push(...CHROME_PROXY_ARGS.filter((a) => !hasArg(userArgs, a.split("=")[0]!)));
  } else if (
    settings.proxy === false &&
    config.browser.launchOptions.proxy === undefined &&
    !hasArg(userArgs, "--proxy-server") &&
    !hasArg(userArgs, "--no-proxy-server")
  ) {
    // Without a switch Chrome follows the system's proxy; `false` asks for direct connections.
    out.args.push("--no-proxy-server");
  }
  // Chrome's own component downloads: through the proxy like the rest (the default), or none.
  out.args.push(...componentUpdateArgs(settings.componentUpdates));
  return out;
}

/** `network` with identity.json's coherent user agent added; `network` itself stays as it is. */
export async function chromeUserAgent(
  network: ChromeNetwork,
  settings: IdentitySettings,
  config: McpConfig,
  env: NodeJS.ProcessEnv,
  { byDefault = false }: { byDefault?: boolean } = {},
): Promise<ChromeNetwork> {
  const out: ChromeNetwork = { ...network, args: [...network.args] };
  const userArgs = (config.browser.launchOptions.args as string[] | undefined) ?? [];
  if (settings.userAgent === "coherent") {
    if (config.browser.contextOptions?.userAgent !== undefined || hasArg(userArgs, "--user-agent"))
      throw new Error(
        'identity.json userAgent "coherent" and a user agent of the server\'s own (--user-agent, --device, or the config) are both set: keep one',
      );
    // Headed Chrome already sends its own reduced user agent; a headless one says
    // HeadlessChrome, so it gets the headed string for the same version.
    if (config.browser.launchOptions.headless) {
      const version = chromeVersion(config, env);
      const major = majorOf(version);
      if (version === undefined || major === undefined)
        throw new Error(
          'userAgent "coherent" needs the installed Chrome\'s version for a headless browser, and turno could not read it: it supports Google Chrome (the chrome channel) or a Chrome given with an executable path',
        );
      const userAgent = reducedUserAgent(major);
      out.args.push(`--user-agent=${userAgent}`);
      out.pin = { userAgent, metadata: await realMetadata(config, env, version, byDefault) };
    }
    const languages = acceptLanguages(settings);
    const given = out.pin?.metadata;
    out.verify = {
      ...(languages ? { languages } : {}),
      ...(settings.timezone ? { timezone: settings.timezone } : {}),
      ...(given
        ? {
            high: {
              fullVersionList: given.fullVersionList,
              architecture: given.architecture,
              platformVersion: given.platformVersion,
            },
          }
        : {}),
    };
  }
  return out;
}

/** Gives every page of the context the pinned user agent and metadata; `ready` resolves once a page has them. */
export function pinUserAgent(context: BrowserContext, pin: UserAgentPin): { ready(page: Page): Promise<void> } {
  const pending = new WeakMap<Page, Promise<void>>();
  const apply = (page: Page) => {
    // The session stays attached: Chrome drops a DevTools client's overrides when it detaches.
    // A page that closes first rejects too; only `ready` (the launch check, a tool's new tab)
    // reports it, so a page that did not get the values fails instead of loading without them.
    const done = context
      .newCDPSession(page)
      .then((session) =>
        session.send("Emulation.setUserAgentOverride", { userAgent: pin.userAgent, userAgentMetadata: pin.metadata }),
      )
      .then(() => undefined)
      .catch((error: Error) => {
        throw new Error(`userAgent "coherent": this page did not take the user agent metadata: ${error.message}`);
      });
    done.catch(() => {});
    pending.set(page, done);
  };
  for (const page of context.pages()) apply(page);
  context.on("page", apply);
  const ready = (page: Page) => pending.get(page) ?? Promise.resolve();
  // A tab a tool opens (browser_tabs) navigates right after newPage resolves: resolve it only
  // once the page has the values, so its first request already carries them.
  const newPage = context.newPage.bind(context);
  context.newPage = async () => {
    const page = await newPage();
    await ready(page);
    return page;
  };
  return { ready };
}

/**
 * The launch check of `userAgent: "coherent"`: loads a blank page of its own on an https origin
 * (client hints exist only in a secure context), answered by a route so no request leaves the
 * machine, reads what the page sees and what the request carried, and refuses the browser when
 * anything contradicts the rest, or the user agent names another version than the Chrome that
 * runs. A headed Chrome shows that tab for a moment. The caller closes the browser on a throw.
 */
export async function verifyCoherence(
  context: BrowserContext,
  version: string,
  expected: ExpectedIdentity,
  pinned?: { ready(page: Page): Promise<void> },
): Promise<void> {
  const page = await context.newPage();
  await pinned?.ready(page);
  let observed: ObservedIdentity;
  let sent: Record<string, string> = {};
  try {
    await page.route(CHECK_URL, async (route) => {
      sent = await route.request().allHeaders();
      await route.fulfill({ status: 200, contentType: "text/html", body: "<title>turno</title>" });
    });
    await page.goto(CHECK_URL, { timeout: 15_000 });
    observed = (await page.evaluate(`(${OBSERVE_SCRIPT})()`)) as ObservedIdentity;
  } finally {
    await page.close().catch(() => {});
  }
  const problems = coherenceProblems(observed, expected);
  const major = majorOf(version);
  const uaMajor = /Chrome\/(\d+)\./.exec(observed.userAgent)?.[1];
  if (major !== undefined && uaMajor !== undefined && Number(uaMajor) !== major)
    problems.push(`the user agent says Chrome ${uaMajor}, but Chrome ${major} runs`);
  if (sent["user-agent"] !== undefined && sent["user-agent"] !== observed.userAgent)
    problems.push("the User-Agent header differs from navigator.userAgent");
  const hinted = sent["sec-ch-ua-platform"];
  if (hinted !== undefined && observed.uaData && hinted !== `"${observed.uaData.platform}"`)
    problems.push(`the Sec-CH-UA-Platform header is ${hinted}, but the page reads ${observed.uaData.platform}`);
  if (problems.length)
    throw new Error(
      `userAgent "coherent": this Chrome would not present one coherent identity, so turno did not use it: ${problems.join("; ")}`,
    );
}
