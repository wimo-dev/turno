/**
 * The one place turno's own code launches a browser type. Every Chrome gets the launch options of
 * the agent's browser (`withIdentityBrowser`).
 */
import type { Browser, BrowserContext, BrowserType } from "patchright-core";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { browserEntries, browserEntryArgs, entryIdentity } from "./agent-mcp.js";
import { playwrightFlags } from "./argv.js";
import { backgroundOptionsPath } from "./background-state.js";
import type { ServedIdentity } from "./doctor.js";
import { names } from "./names.js";
import { reportProfilePermissions } from "./profile-permissions.js";
import { type McpConfig, playwright, upstream } from "./upstream.js";

/**
 * As upstream does for `--browser chromium`: the downloaded build has no setuid sandbox helper
 * on Linux, where user namespaces are often restricted.
 */
export function isChromeForTestingOnLinux(browser: string | undefined, platform: NodeJS.Platform): boolean {
  return platform === "linux" && browser === "chrome-for-testing";
}

/** Where a command's Chrome starts from: the identity, its browser and the caller's environment. */
export interface LaunchFor {
  id?: string;
  browser?: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** A config the agent's browser cannot resolve; default: one line on stderr. */
  onProblem?: (problem: AgentOptionsProblem) => void;
}

export interface AgentOptionsProblem {
  source: string;
  /** A fixed phrase: never the parser's message or any of the config's text, which can hold secrets. */
  message: string;
}

/** What went wrong, in fixed words: an error's own message can quote the config it read. */
function problemOf(err: unknown): string {
  if (err instanceof SyntaxError) return "it cannot be read as JSON";
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && code.startsWith("commander.")) return "it has arguments the server does not take";
  if (code === "ENOENT") return "a file it names is not there";
  return "it does not resolve as a config of the agent's browser";
}

let served: ((env: NodeJS.ProcessEnv) => readonly ServedIdentity[]) | undefined;
/** The host's servers for each identity (turno: mcp.toml), read like the agents' registrations. */
export function useServedIdentities(servers: typeof served): void {
  served = servers;
}

/** Upstream's flags, parsed as the server parses them (`runHost`), with an action that starts nothing. */
function parseFlags(flags: string[]): Record<string, unknown> {
  const program = new (upstream().utils.program.constructor)();
  upstream().tools.decorateMCPCommand(program);
  program.action(() => {});
  program.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
  return program.parse(flags, { from: "user" }).opts();
}

/** True when the last background server's options file says the value is off; one it cannot read says so and counts as absent. */
function backgroundTurnsOff(file: string, report: (p: AgentOptionsProblem) => void): boolean {
  if (!existsSync(file)) return false;
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { chromiumSandbox?: unknown }).chromiumSandbox === false;
  } catch {
    report({ source: file, message: "it cannot be read" });
    return false;
  }
}

/**
 * True where the agent's browser starts with the value off: Linux as root, where Chrome requires
 * it, or a config of the identity's agent that resolves it off (the caller's environment, each
 * registration in the agents' config files with its own arguments and environment, and the last
 * background server). A source that cannot be read leaves the default in place unless another source turns it off.
 */
async function agentTurnsOff(at: LaunchFor): Promise<boolean> {
  if ((at.platform ?? process.platform) === "linux" && process.getuid?.() === 0) return true;
  const sources = [{ source: at.env.PLAYWRIGHT_MCP_CONFIG || "the environment", args: [] as string[], env: at.env }];
  const report = at.onProblem ?? ((p) => process.stderr.write(`${names().browser}: ${problemLine(p)}\n`));
  if (at.id !== undefined) {
    if (backgroundTurnsOff(backgroundOptionsPath(at.id, at.env), report)) return true;
    const { entries, errors } = browserEntries(at.env);
    // An agent's config file that cannot be read may hold the identity's registration.
    if (errors[0]) report({ source: errors[0].file, message: "it cannot be read" });
    for (const e of entries.filter((entry) => entryIdentity(entry) === at.id))
      sources.push({ source: e.file, args: browserEntryArgs(e), env: { ...at.env, ...e.env } });
    let blocks: readonly ServedIdentity[] = [];
    try {
      blocks = served?.(at.env) ?? [];
    } catch {
      report({ source: "the host's servers (mcp.toml)", message: "they cannot be read" });
    }
    for (const s of blocks.filter((server) => server.identity === at.id))
      sources.push({
        source: `[server.${s.name}]`,
        args: browserEntryArgs({ ...(s.command ? { command: s.command } : {}), args: [...(s.args ?? [])] }),
        env: { ...at.env, ...s.env },
      });
  }
  for (const { source, args, env } of sources) {
    try {
      const config = await upstream().tools.resolveCLIConfigForMCP(parseFlags(playwrightFlags(args)), env);
      if (config.browser.launchOptions.chromiumSandbox === false) return true;
    } catch (err) {
      report({ source, message: problemOf(err) });
    }
  }
  return false;
}

/** What a command says about a config the agent's browser cannot resolve. */
function problemLine(p: AgentOptionsProblem): string {
  return `the agent's browser options could not be read from ${p.source}: ${p.message}. Chrome starts with its default launch options`;
}

/**
 * The options a Chrome for the identity's browser (identity.json `browser`) starts with: off where
 * the agent's browser starts with it off (`agentTurnsOff`), and for the exception above; on
 * otherwise.
 */
export async function chromeLaunchOptions<T extends object>(
  options: T,
  at: LaunchFor,
): Promise<T & { chromiumSandbox: boolean }> {
  const off = isChromeForTestingOnLinux(at.browser, at.platform ?? process.platform) || (await agentTurnsOff(at));
  return { ...options, chromiumSandbox: !off };
}

/**
 * Where Chrome says no sandbox is usable here, its error gets one more line: the opt-out the
 * agent's browser takes, for the person to choose. Nothing else changes.
 */
function namingOptOut<T>(launch: Promise<T>): Promise<T> {
  return launch.catch((err: unknown) => {
    if (err instanceof Error && /no usable sandbox/i.test(err.message))
      err.message += `\n${names().browser}: to run Chrome without it, if you choose to, the agent's browser takes the server flag --no-sandbox or "chromiumSandbox": false under browser.launchOptions in its config file; login and the session commands follow it`;
    throw err;
  });
}

export interface PersistentLauncher<O, C> {
  launchPersistentContext(dir: string, options: O): Promise<C>;
}

/** Starts a Chrome profile for one of turno's commands (login, session export and import, doctor). */
export async function launchChrome(
  dir: string,
  at: LaunchFor,
  options: Parameters<BrowserType["launchPersistentContext"]>[1],
): Promise<BrowserContext> {
  const { chromium } = await import("patchright-core");
  return launchChromeWith(chromium, dir, at, options ?? {});
}

/** The same with the caller's Chromium launcher: the bench also runs stock playwright-core. */
export async function launchChromeWith<O extends object, C>(
  chromium: PersistentLauncher<O, C>,
  dir: string,
  at: LaunchFor,
  options: O,
): Promise<C> {
  if (at.id !== undefined) reportProfilePermissions(at.id, at.env, dir);
  return namingOptOut(chromium.launchPersistentContext(dir, await chromeLaunchOptions(options, at)));
}

/**
 * Starts a Chrome without a profile for an MCP config's browser, with the value its launch options
 * hold (the one the agent's browser runs with), or the default when they hold none.
 */
export async function launchChromeFor(
  launchOptions: Readonly<Record<string, unknown>>,
  options: Parameters<BrowserType["launch"]>[0],
): Promise<Browser> {
  const { chromium } = await import("patchright-core");
  return namingOptOut(chromium.launch({ ...options, chromiumSandbox: launchOptions.chromiumSandbox !== false }));
}

/** Starts a WebKit browser from the matching driver in the user's cache. */
export function launchWebKit(dir: string, options: McpConfig["browser"]["launchOptions"]): Promise<Browser> {
  const { webkit } = createRequire(import.meta.url)(dir) as {
    webkit: { launch(options: McpConfig["browser"]["launchOptions"]): Promise<Browser> };
  };
  return webkit.launch(options);
}

/**
 * Starts the agent's browser with the options upstream resolved, with `withIdentityBrowser`
 * applied, and the default for Chromium when they hold none. Camoufox passes its own Firefox.
 */
export function launchConfigured(
  browserName: McpConfig["browser"]["browserName"],
  dir: string,
  type: PersistentLauncher<Record<string, unknown>, BrowserContext> | undefined,
  options: Readonly<Record<string, unknown>>,
): Promise<BrowserContext> {
  type ??= playwright()[browserName];
  return namingOptOut(
    type.launchPersistentContext(
      dir,
      browserName === "chromium" ? { ...options, chromiumSandbox: options.chromiumSandbox !== false } : options,
    ),
  );
}
