import { spawn } from "node:child_process";
import type { FlagSpec, Io, Parsed } from "turno-core/cli";
import { type ExecCommand, browserEntries } from "../agent-mcp.js";
import type { BrowserFunctions } from "../api.js";
import type { DoctorOptions, ServedIdentity } from "../doctor.js";
import type { SettingsPatch } from "../settings.js";
import { type CliNames, STANDALONE_NAMES } from "../names.js";
import { appWindowCommand } from "./app-window.js";
import type { DoTransport } from "./do.js";
import { type BackgroundDoDeps, backgroundTransport, defaultBackgroundDoDeps } from "./do-background.js";

/**
 * What the identity commands need from the program that runs them. They run as `turno-browser
 * <cmd>` on their own, and as `turno browser <cmd>` and `turno identity ... browser:<id>` inside
 * turno-cli, which passes a host of its own for what only turno has: the mcp.toml block, the
 * gateway that `do` goes through, and its own command names in hints and help.
 */

export type { CliNames } from "../names.js";

export interface BrowserCliHost {
  names: CliNames;
  /** The paragraph after the subcommands in the group's help. */
  footer: string;
  /** The summary of `add` in the help: what it prints once the identity exists. */
  addSummary: string;
  /** What `add` prints once the identity exists: how an agent reaches it. */
  connect(id: string, settings: SettingsPatch, io: Io): void;
  /**
   * `serve <id>`: serve an identity that exists through the host's gateway (turno: its
   * `[server.browser-<id>]` block in mcp.toml, then a sync). turno-browser checks the id, that the
   * identity exists and reads its sharing; the host parses its own flags. Without it there is no
   * `serve`.
   */
  serve?: ServeHook;
  /** What `remove` prints once the identity is gone. */
  removed?(id: string, io: Io): void;
  /** What has to change outside identity.json after `set --sharing`. */
  sharingNote?(id: string, sharing: "session" | "tabs" | undefined): string;
  /** Who likely holds a busy identity, and what to wait for, for `login`. */
  busy?: { holder: string; end: string };
  /** How the server starts again, for set's notes: "a new agent session". */
  restart: string;
  /**
   * The servers that run turno-browser-mcp for each identity, for the doctor's sharing check and
   * the launch options of login and the session commands.
   */
  servers?(env: NodeJS.ProcessEnv): ServedIdentity[];
  /**
   * The turno-browser servers in the agents' own config files, for the doctor's registration
   * checks: turno-browser on its own (inside turno, `turno mcp sync` writes those files).
   */
  agents?(env: NodeJS.ProcessEnv): NonNullable<DoctorOptions["agents"]>;
  /** How `do` reaches the identity's server. Without one, `do` says what it needs. */
  doTransport?: DoTransport;
  /** Whether `Next:` hints print (turno's config.toml `hints`); on when not given. */
  hints?(env: NodeJS.ProcessEnv): boolean;
}

/** What `serve` is in the help, and what it does once the identity is known to exist. */
export interface ServeHook {
  /** The arguments after the id, for the usage line. */
  synopsis: string;
  summary: string;
  details?: string;
  flags: FlagSpec;
  /** `sharing` is the identity's own: identity.json, else "session" in attach mode, else "tabs". */
  run(id: string, sharing: "session" | "tabs", flags: Parsed, io: Io): Promise<number>;
}

/**
 * Opens a link in the default browser (`live`); with `app`, as an app window of a Chromium
 * browser when there is one (`app-window.ts`). Tests inject a fake.
 */
export type OpenUrl = (url: string, io: Io, options?: { app?: boolean }) => Promise<void>;

/** How the vault and session commands read what a person types; tests replace it. */
export interface VaultInput {
  /** True when a person types on a terminal (hidden prompts), false when stdin is a pipe. */
  isTty(): boolean;
  hidden(prompt: string): Promise<string>;
  visible(prompt: string): Promise<string>;
  /** All of stdin. */
  stdin(): Promise<string>;
}

export interface CliDeps {
  /** The functions the commands call: turno-browser's own, or a test's fakes. */
  api: BrowserFunctions;
  /** True when a person can answer a question (a terminal, and no --no-input or agent session). */
  interactive(io: Io): boolean;
  /** Ask a yes/no question; true only for an explicit yes. */
  confirm(question: string, io: Io): Promise<boolean>;
  openUrl?: OpenUrl;
  input?: VaultInput;
  /** All of stdin, for `do <id> type <ref> -`. */
  stdin?: () => Promise<string>;
  /** The platform `do emulate` checks against (default: this machine's). */
  platform?: NodeJS.Platform;
  /** Runs an agent's `mcp add` command for `init` (default: spawn it on this terminal). */
  run?: (command: string, args: readonly string[], io: Io) => Promise<number>;
  /**
   * Runs an agent's `mcp add` or `mcp remove` with its output captured: `init --yes` without a
   * terminal and `remove` (default: spawn it). Tests pass a fake, never the real agent.
   */
  exec?: ExecCommand;
}

/** Everything a command gets: the host and the dependencies. */
export interface Ctx {
  host: BrowserCliHost;
  names: CliNames;
  deps: CliDeps;
  api: BrowserFunctions;
}

export function context(host: BrowserCliHost, deps: CliDeps): Ctx {
  return { host, names: host.names, deps, api: deps.api };
}

/**
 * What opens a link in the default browser: `open` on macOS, `xdg-open` on Linux, and on Windows
 * the URL handler of the shell, called without cmd.exe so that `&` in a link stays a character.
 */
export function openUrlCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
  return { command: "xdg-open", args: [url] };
}

function detached(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore", env, detached: true, windowsHide: true });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** Opens the link with `openUrlCommand`, or as an app window, detached so the command can exit. */
export const openInBrowser: OpenUrl = async (url, io, options = {}) => {
  if (!/^https?:\/\//.test(url)) throw new Error(`refusing to open ${JSON.stringify(url)}: only http(s) links`);
  if (options.app) {
    const app = appWindowCommand(url);
    if (app) {
      try {
        return await detached(app.command, app.args, io.env);
      } catch {
        /* that browser did not start: a tab of the default browser instead */
      }
    }
  }
  const { command, args } = openUrlCommand(url);
  await detached(command, args, io.env);
};

/** The line `add` prints for wiring an agent: `setup` prints the config it names. */
function setupLine(id: string): string {
  return `turno-browser setup claude-code --identity ${id}`;
}

/** turno-browser on its own: no mcp.toml, no gateway; `do` goes through the background server. */
export function standaloneHost(doDeps: BackgroundDoDeps = defaultBackgroundDoDeps): BrowserCliHost {
  return {
    names: STANDALONE_NAMES,
    footer: `Identities are persistent Chrome profiles that turno-browser-mcp serves to your coding agents.
Ids use lowercase letters, digits, "-" and "_", for example "work". Every identity keeps its
settings in identity.json (turno-browser show <id>), its sign-ins in its own profile, and its
credentials in the secret store (turno-browser vault).`,
    addSummary: "create an identity (pinned to this time zone) and print how an agent uses it",
    connect(id, _settings, io) {
      // No inline "# comment" on a command line: zsh does not take comments typed at its prompt,
      // so a pasted line would pass the comment's words as arguments.
      io.out("\nNext:");
      io.out(`  turno-browser login ${id}`);
      io.out("      sign in to your sites by hand once; the cookies stay in the profile");
      io.out(`  ${setupLine(id)}`);
      io.out("      prints how Claude Code gets this browser (also codex, cursor, copilot, gemini, antigravity, json)");
      io.out(`Any other MCP client runs: turno-browser-mcp --identity ${id}`);
    },
    restart: "a new agent session",
    agents: browserEntries,
    doTransport: backgroundTransport(doDeps),
  };
}
