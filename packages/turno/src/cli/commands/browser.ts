import { basename } from "node:path";
import type {
  API_VERSION,
  BrowserApi,
  BrowserCli,
  BrowserCliHost,
  OpenUrl,
  ServeHook,
  ServedIdentity,
} from "turno-browser";
import { TURNO_NAMES } from "turno-core/paths";
import { type Manifest, isSecretRef, loadManifest } from "../../core/manifest.js";
import { paths, tildify } from "../../core/paths.js";
import { setValue } from "../../core/toml-edit.js";
import { bool } from "../args.js";
import { hintsOn } from "../hints.js";
import { type Command, type Io, paint } from "../io.js";
import { WRITE_FLAGS } from "./mcp-add.js";
import { type LoadOptions, OPTIONAL, loadOptional, notInstalled } from "../optional.js";
import { type DoDeps, defaultDoDeps, mcpdTransport } from "./browser-do.js";

/**
 * `turno browser <cmd>`: turno-browser's identity commands (`turno-browser <cmd>` on their own),
 * run through its typed api with turno's host: turno's command names, the mcp.toml block `add`
 * prints, the mcp.toml servers the doctor checks against `sharing`, and mcpd as the transport of
 * `do`. turno-browser is an optional package: its types come with `import type`, which the build
 * erases, and the package is loaded at run time.
 */
export type { BrowserApi };

/**
 * The API version this turno was built against. Typed by the package's own constant, so a
 * change of its API_VERSION in the workspace fails the typecheck until this line follows.
 */
export const BROWSER_API: typeof API_VERSION = { major: 1, minor: 19 };

/** What the package exports that the loader looks at. */
interface BrowserPackage {
  API_VERSION: unknown;
  api: BrowserApi;
}

export const INSTALL_HINT = OPTIONAL.browser.install;
export const NOT_INSTALLED = notInstalled(OPTIONAL.browser);

/** The summary in `turno help` (registry.ts HELP_SUMMARY). */
const SUMMARY = "developer tool: compare browser engines (needs turno-browser)";

/** A turno-browser this command can drive: its API object has the calls every subcommand needs. */
function isBrowserPackage(mod: unknown): mod is BrowserPackage {
  const api = (mod as Partial<BrowserPackage> | undefined)?.api as Partial<BrowserApi> | undefined;
  return (
    typeof api === "object" &&
    api !== null &&
    Array.isArray(api.ENGINES) &&
    typeof api.listIdentities === "function" &&
    typeof api.cli === "function"
  );
}

/**
 * Load turno-browser's API: next to this install first, then (with `global`) from the global
 * npm folder, which a Homebrew or npx install of turno cannot see on its own (loadOptional). A
 * package whose API_VERSION does not fit is refused with one message that says what to update.
 */
export async function loadBrowser(
  options: Pick<LoadOptions<BrowserPackage>, "global" | "env" | "importer" | "globalRoot" | "unchecked"> = {},
): Promise<BrowserApi | undefined> {
  const mod = await loadOptional(OPTIONAL.browser, { ...options, api: BROWSER_API, guard: isBrowserPackage });
  return mod?.api;
}

export interface BrowserDeps {
  load(io: Io): Promise<BrowserApi | undefined>;
  /** True when a person can answer a question (a terminal, and no --no-input or agent session). */
  interactive(io: Io): boolean;
  /** Ask a yes/no question; true only for an explicit yes. */
  confirm(question: string, io: Io): Promise<boolean>;
  /** Opens a link in the default browser (`turno browser live`); tests inject a fake. */
  openUrl?: OpenUrl;
}

async function askOnTerminal(question: string): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

export const defaultDeps: BrowserDeps = {
  load: async (io) => {
    const unchecked: string[] = [];
    const mod = await loadBrowser({ global: true, env: io.env, unchecked });
    for (const why of unchecked) io.err(`turno: ${why}, so turno did not look in pnpm's global folders`);
    return mod;
  },
  interactive: (io) => Boolean(io.ask),
  confirm: (question) => askOnTerminal(question),
};

const FOOTER = `A developer diagnostic for browser engine compatibility. It needs the separate
turno-browser package (${INSTALL_HINT}).
Identities are persistent Chrome profiles served by turno-browser-mcp, one session at a time
through mcpd; turno identity manages them too (browser:<id>). Ids use lowercase letters,
digits, "-" and "_", for example "work".
turno browser do <id> <action> runs one action (open, snapshot, click, type, read...) on an
identity's browser through mcpd, for coding agents that prefer shell commands (do --help).`;

/** The value of `--flag v` or `--flag=v` in a server's args. */
function flagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i]!.startsWith(`${flag}=`)) return args[i]!.slice(flag.length + 1);
  }
  return undefined;
}

/** The value of the last `--flag v` or `--flag=v` in `args`: the one turno-browser-mcp keeps. */
function lastFlagValue(args: readonly string[], flag: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) value = args[i + 1];
    else if (args[i]!.startsWith(`${flag}=`)) value = args[i]!.slice(flag.length + 1);
  }
  return value;
}

/**
 * The mcp.toml servers that run turno-browser-mcp for an identity, for the doctor's check of
 * `exclusive` against the identity's `sharing`, and for the launch options of login and the
 * session commands (their args and env). An unreadable mcp.toml gives none (`turno doctor`
 * reports it).
 */
export function servedIdentities(env: NodeJS.ProcessEnv): ServedIdentity[] {
  let manifest: Manifest;
  try {
    manifest = loadManifest(env);
  } catch {
    return [];
  }
  const out: ServedIdentity[] = [];
  for (const [name, server] of Object.entries(manifest.servers)) {
    if (server.kind !== "stdio") continue;
    const runs = [server.command, ...server.args].some((a) => basename(a) === "turno-browser-mcp");
    const identity = flagValue(server.args, "--identity");
    if (!runs || !identity) continue;
    const sharing = flagValue(server.args, "--sharing");
    // The flag wins over the server's environment, as turno-browser-mcp reads them.
    const nearest = lastFlagValue(server.args, "--nearest") ?? server.env.TURNO_BROWSER_NEAREST;
    const changeWaits = lastFlagValue(server.args, "--change-waits") ?? server.env.TURNO_BROWSER_CHANGE_WAITS;
    const strictCaptures = lastFlagValue(server.args, "--strict-captures") ?? server.env.TURNO_BROWSER_STRICT_CAPTURES;
    const captureCover = lastFlagValue(server.args, "--capture-cover") ?? server.env.TURNO_BROWSER_CAPTURE_COVER;
    // A value resolved when the server starts (keychain:, env:) is not known here.
    const env = Object.entries(server.env).filter(([, v]) => !isSecretRef(v));
    out.push({
      name,
      identity: identity.replace(/^browser:/, ""),
      exclusive: server.exclusive,
      scope: server.scope,
      ...(sharing ? { sharing } : {}),
      ...(nearest ? { nearest } : {}),
      ...(changeWaits ? { changeWaits } : {}),
      ...(strictCaptures ? { strictCaptures } : {}),
      ...(captureCover ? { captureCover } : {}),
      command: server.command,
      args: server.args,
      ...(env.length ? { env: Object.fromEntries(env) } : {}),
    });
  }
  return out;
}

const SERVE_DETAILS = `Adds the identity's [server.browser-<id>] block to mcp.toml, the same block
turno browser add prints, with the identity's sharing (each session in its own
tabs, or one session at a time), then runs turno mcp sync. For an identity that
exists; turno browser add creates one. --profile (repeatable) serves it only to
those profiles. A block already there is kept unless --force replaces it (the
change is shown first). --dry-run prints the block and the sync plan and writes
nothing; --no-sync writes mcp.toml only. Undo it with the turno undo line it prints.`;

/** `turno browser serve <id>`: turno-browser's own block for the identity, written like `turno mcp add`. */
function serveHook(mod: Pick<BrowserApi, "manifestSnippet">): ServeHook {
  return {
    synopsis: "[--profile <p>]... [--force] [--no-sync] [--dry-run]",
    summary: "serve an identity to your agents: its block into mcp.toml, then turno mcp sync",
    details: SERVE_DETAILS,
    flags: WRITE_FLAGS,
    async run(id, sharing, flags, io) {
      const { profilesFlag, writeServer } = await import("./mcp-add.js");
      const name = `browser-${id}`;
      let block = mod.manifestSnippet(id, { sharing });
      const profiles = profilesFlag(flags, io);
      if (profiles) block = setValue(block, `server.${name}`, "profiles", profiles);
      const other = servedIdentities(io.env).filter((s) => s.identity === id && s.name !== name);
      if (other.length)
        io.err(
          `${paint(io, "warning", "33")}: ${other.map((s) => `[server.${s.name}]`).join(", ")} in mcp.toml already serves${other.length > 1 ? "" : "s"} ${id}; a profile that gets both has two servers on one browser profile`,
        );
      return writeServer(io, {
        name,
        block,
        command: `browser serve ${id}`,
        force: bool(flags, "force"),
        dryRun: bool(flags, "dry-run"),
        sync: !bool(flags, "no-sync"),
      });
    },
  };
}

/** turno's host for turno-browser's commands: what only turno has. */
export function turnoHost(mod: BrowserApi, doDeps: DoDeps = defaultDoDeps): BrowserCliHost {
  const mcpFile = (env: NodeJS.ProcessEnv) => tildify(paths(env).mcpFile, env);
  return {
    names: TURNO_NAMES,
    footer: FOOTER,
    addSummary: "create an identity (pinned to this time zone) and print its mcp.toml block",
    connect(id, settings, io) {
      io.out(
        `\nAdd this to ${mcpFile(io.env)} and run \`turno mcp sync\`, or let \`turno browser serve ${id}\` do both:\n`,
      );
      // Every session in its own tabs by default; attach mode serves one session at a time.
      const sharing = settings.sharing ?? (typeof settings.attach === "string" ? "session" : "tabs");
      io.out(mod.manifestSnippet(id, { sharing }));
      io.out(`Sign in to your sites once with \`turno identity login browser:${id}\`.`);
    },
    serve: serveHook(mod),
    removed(id, io) {
      io.out(`Remove its [server.browser-${id}] block from ${mcpFile(io.env)} if you added one.`);
    },
    // mcpd decides how many sessions reach the server, so `sharing` needs mcp.toml to follow.
    sharingNote: (id, sharing) =>
      sharing !== "session"
        ? `In mcp.toml, set exclusive = false for [server.browser-${id}] (and drop lease), then run \`turno mcp sync\`: mcpd then lets every session in, and each gets its own tabs.`
        : `In mcp.toml, set exclusive = true for [server.browser-${id}], then run \`turno mcp sync\`: one agent session at a time.`,
    busy: { holder: "probably an MCP session through mcpd", end: "its lease to end" },
    restart: "a new agent session, or turno mcp daemon restart",
    servers: servedIdentities,
    doTransport: mcpdTransport(doDeps),
    hints: hintsOn,
  };
}

/** turno-browser's commands with turno's host, on the functions of `mod`. */
export function browserCli(
  mod: BrowserApi,
  deps: BrowserDeps = defaultDeps,
  doDeps: DoDeps = defaultDoDeps,
): BrowserCli {
  return mod.cli(turnoHost(mod, doDeps), {
    api: mod,
    interactive: deps.interactive,
    confirm: deps.confirm,
    ...(deps.openUrl ? { openUrl: deps.openUrl } : {}),
    ...(doDeps.stdin ? { stdin: doDeps.stdin } : {}),
  });
}

/** Run one browser subcommand with a loaded module. `identity` uses it for browser:<id>. */
export function dispatch(
  mod: BrowserApi,
  sub: string,
  rest: string[],
  io: Io,
  deps: BrowserDeps = defaultDeps,
): Promise<number> {
  return browserCli(mod, deps).run(sub, rest, io);
}

/** `turno browser` before turno-browser is there: the usage says how to install it. */
const FALLBACK_USAGE = `Usage:
  turno browser <command> [args]

${FOOTER}`;

/**
 * The `browser` command. `preloaded` is the module the registry loaded to describe the
 * subcommands (help, completion, the docs); null when it is not installed. Without it the
 * command loads the module when it runs, with `deps` (tests inject a fake).
 */
export function browserCommand(
  deps: BrowserDeps = defaultDeps,
  doDeps: DoDeps = defaultDoDeps,
  preloaded?: BrowserApi | null,
): Command {
  const run: Command["run"] = async (args, io) => {
    const mod = preloaded === null ? undefined : (preloaded ?? (await deps.load(io)));
    if (!mod) {
      if (!args.length || args[0] === "--help" || args[0] === "-h" || args[0] === "help" || args.includes("--help")) {
        io.out(FALLBACK_USAGE);
        return 0;
      }
      io.err(`turno: ${NOT_INSTALLED}`);
      return 1;
    }
    return browserCli(mod, deps, doDeps).command.run(args, io);
  };
  if (!preloaded) return { summary: SUMMARY, usage: FALLBACK_USAGE, run };
  const described = browserCli(preloaded, deps, doDeps).command;
  return { ...described, summary: SUMMARY, run };
}

/** turno-browser when it loads without a word, for the registry: undefined when it does not. */
export async function preload(): Promise<BrowserApi | null | undefined> {
  try {
    const unchecked: string[] = [];
    // Not found with a folder unchecked: the command looks again when it runs, and says which.
    return (await loadBrowser({ global: true, env: process.env, unchecked })) ?? (unchecked.length ? undefined : null);
  } catch {
    // An API that does not fit: the command loads it again when it runs, and says what to update.
    return undefined;
  }
}

/** The command as the registry loads it: described by the installed turno-browser. */
export async function loadCommand(): Promise<Command> {
  return browserCommand(defaultDeps, defaultDoDeps, await preload());
}
