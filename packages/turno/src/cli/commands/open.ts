import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { loadConfig } from "../../core/config.js";
import { ensurePrivateDir, findOnPath } from "../../core/paths.js";
import { profileFromConfigDir } from "../../core/profiles.js";
import { Exit } from "../exit.js";
import { type Command, type Io, fail } from "../io.js";
import { hasDisplay, withoutTurnoBrowser } from "../launchers.js";
import { checkName } from "./setup.js";

const USAGE = [
  "Usage: turno open [profile] <url>",
  "",
  "claude.ai and claude.com links open in the profile's isolated Google Chrome profile,",
  'or in the default browser when profiles.<name>.browser = "default". Other links',
  "always open in the default browser. Only http(s) and mailto links are accepted.",
  "Claude Code calls this through $BROWSER. Typed in a terminal outside a profile's session,",
  "a claude.ai link without a profile shows the profiles to choose from.",
  "On Linux without a display (DISPLAY and WAYLAND_DISPLAY unset) the link is printed instead.",
  "",
  "Examples:",
  "  $ turno open https://claude.ai/new",
  "  $ turno open work https://claude.ai/new",
].join("\n");

/** claude.ai and claude.com links (and their subdomains) open with the profile's account. */
export function isClaudeUrl(url: string): boolean {
  return /^https:\/\/([A-Za-z0-9-]+\.)*claude\.(ai|com)\//.test(url);
}

/**
 * Links turno hands to the system opener: http(s) and mailto only. `open` and `xdg-open` also
 * run file paths, file:// URLs and custom schemes, and read a leading `-` as an option.
 */
export function isOpenableUrl(url: string): boolean {
  return !url.startsWith("-") && /^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(url);
}

/** Chrome executables looked up on PATH on Linux, in order. */
export const LINUX_CHROMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

/**
 * The Chrome program on Linux: TURNO_CHROME_BIN (a path, or a name on PATH) when it is an
 * executable file, else the first of LINUX_CHROMES on PATH.
 */
export function linuxChrome(env: NodeJS.ProcessEnv): string | undefined {
  if (env.TURNO_CHROME_BIN) return findOnPath(env.TURNO_CHROME_BIN, env);
  return LINUX_CHROMES.map((c) => findOnPath(c, env)).find(Boolean);
}

/**
 * Set in the environment of whatever `turno open` starts. A `turno open` that finds it was
 * started, directly or not, by another one: xdg-open with no desktop runs $BROWSER, which a
 * launcher points at turno-open, so passing the link on again would loop.
 */
export const OPENING_ENV = "TURNO_OPENING";

/**
 * The environment for what opens a link: BROWSER without turno open in it (so xdg-open cannot
 * run turno-open again). The system opener (`open`, `xdg-open`) also gets the marker; a Chrome
 * started directly does not, since it never reads BROWSER and may stay running as the browser,
 * passing the marker to everything it starts.
 */
export function openerEnv(inv: OpenInvocation, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = withoutTurnoBrowser(env);
  if (inv.detach) delete out[OPENING_ENV];
  else out[OPENING_ENV] = "1";
  return out;
}

function chromeApp(env: NodeJS.ProcessEnv): string {
  return env.TURNO_CHROME_APP || "/Applications/Google Chrome.app";
}

/** What to spawn for a link. `detach` is true for a browser started directly (it keeps running). */
export interface OpenInvocation {
  command: string;
  args: string[];
  detach?: boolean;
}

/** A link nothing here can show (Linux without a display): turno open prints it. */
export interface PrintLink {
  print: string;
}

/** The Chrome profile a claude.ai link opens in, or undefined for the default browser. */
function chromeProfile(
  profile: string | undefined,
  url: string,
  env: NodeJS.ProcessEnv,
): { name: string; dir: string } | undefined {
  if (!isClaudeUrl(url)) return undefined;
  const config = loadConfig(env);
  const name = profile ?? profileFromConfigDir(env.CLAUDE_CONFIG_DIR, config, env) ?? config.system;
  if (!name) return undefined;
  checkName(name);
  if (config.profiles[name]?.browser === "default") return undefined;
  return { name, dir: config.open.chromeDir };
}

/**
 * The command that opens `url` on `platform`: `open` on macOS (Chrome through the app bundle),
 * `xdg-open` on Linux (Chrome found on PATH), or the link to print on Linux without a display.
 * Throws a usage error for anything that is not an http(s) or mailto link, and on other platforms.
 */
export function openInvocation(
  profile: string | undefined,
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): OpenInvocation | PrintLink {
  if (!isOpenableUrl(url)) fail(`refusing to open ${JSON.stringify(url)}: only http(s) and mailto links`);
  if (platform !== "darwin" && platform !== "linux") fail(`turno open supports macOS and Linux, not ${platform}`);
  // No browser can show a window here (SSH, a server), and xdg-open would fall back to $BROWSER.
  if (!hasDisplay(env, platform)) return { print: url };
  const chrome = chromeProfile(profile, url, env);
  if (platform === "darwin") {
    if (!chrome || !existsSync(chromeApp(env))) return { command: "open", args: [url] };
    ensurePrivateDir(chrome.dir, env);
    return {
      command: "open",
      args: [
        "-na",
        "Google Chrome",
        "--args",
        `--user-data-dir=${chrome.dir}`,
        `--profile-directory=${chrome.name}`,
        url,
      ],
    };
  }
  const bin = chrome && linuxChrome(env);
  if (chrome && bin) {
    ensurePrivateDir(chrome.dir, env);
    return {
      command: bin,
      args: [`--user-data-dir=${chrome.dir}`, `--profile-directory=${chrome.name}`, url],
      detach: true,
    };
  }
  if (!findOnPath("xdg-open", env)) fail("cannot open links: xdg-open is not installed (package xdg-utils)");
  return { command: "xdg-open", args: [url] };
}

/** The `open` argv on macOS (kept for callers that only target macOS). */
export function openArgs(profile: string | undefined, url: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return (openInvocation(profile, url, env, "darwin") as OpenInvocation).args;
}

/**
 * The profile for a claude.ai link typed in a terminal without one: outside a profile's session
 * a person chooses (the system profile first). Claude Code calling through $BROWSER, a script or
 * an agent never sees the picker and keeps the default.
 */
async function chooseProfile(url: string, io: Io): Promise<string | undefined> {
  if (!io.ask || !isOpenableUrl(url) || !isClaudeUrl(url)) return undefined;
  const config = loadConfig(io.env);
  // A profile's session (its launcher sets CLAUDE_CONFIG_DIR) opens links with its own account.
  if (io.env.CLAUDE_CONFIG_DIR && profileFromConfigDir(io.env.CLAUDE_CONFIG_DIR, config, io.env)) return undefined;
  const { pickProfile } = await import("../picker.js");
  return pickProfile(io, {
    command: "open",
    title: "Open the link with",
    agent: "claude",
    ...(config.system ? { initial: config.system } : {}),
  });
}

/** `turno open [profile] <url>` on `platform` (tests pass one). */
export async function openUrl(args: string[], io: Io, platform: NodeJS.Platform = process.platform): Promise<number> {
  if (args.length > 2) fail("usage: turno open [profile] <url>");
  let [profile, url] = args.length === 2 ? [args[0], args[1]] : [undefined, args[0]];
  if (!url) fail("usage: turno open [profile] <url>");
  if (io.env[OPENING_ENV]) {
    io.err(
      `turno: open: refusing to open the link: another turno open started this one (${OPENING_ENV} is set), so it would loop`,
    );
    io.out(url);
    return Exit.failure;
  }
  // Without a display the link is printed, so there is no account to choose.
  if (hasDisplay(io.env, platform)) profile ??= await chooseProfile(url, io);
  const inv = openInvocation(profile, url, io.env, platform);
  if ("print" in inv) {
    io.err("turno: open: no display here, so nothing can show the link. Open it on a computer with a browser:");
    io.out(inv.print);
    return Exit.ok;
  }
  const env = openerEnv(inv, io.env);
  return new Promise<number>((resolve) => {
    const child = spawn(
      inv.command,
      inv.args,
      inv.detach ? { stdio: "ignore", env, detached: true } : { stdio: "inherit", env },
    );
    child.on("error", (err: NodeJS.ErrnoException) => {
      io.err(`turno: open: ${err.code === "ENOENT" ? `${inv.command} not found` : err.message}`);
      resolve(1);
    });
    if (inv.detach) {
      // Chrome either hands the link to a running instance and exits, or becomes the browser.
      child.on("spawn", () => {
        child.unref();
        resolve(0);
      });
    } else {
      child.on("exit", (code) => resolve(code ?? 1));
    }
  });
}

export const command: Command = {
  summary: "open a claude.ai link with an account (default: the session's)",
  usage: USAGE,
  async run(args, io) {
    if (args.includes("--help") || args.includes("-h")) {
      io.out(USAGE);
      return 0;
    }
    return openUrl(args, io);
  },
};
