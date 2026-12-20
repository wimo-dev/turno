import { BROWSER_NAMES_VAR, TURNO_NAMES as CORE_TURNO_NAMES, withTurnoNames } from "turno-core/paths";

/**
 * How the commands a message suggests are typed. turno-browser's own commands work for every
 * install, so messages name them by default (`turno-browser login school`), the MCP server's
 * included. When turno-cli runs the identity commands as `turno browser <cmd>` and
 * `turno identity ... browser:<id>`, its host sets turno's names for that process, so its
 * hints, errors and doctor fixes keep naming the commands the person typed. A server turno
 * starts gets them from `TURNO_BROWSER_NAMES=turno` in its env, read by `namesFor`.
 */

/** How the commands are typed, for hints, examples and messages. */
export interface CliNames {
  /** The program, as errors start: `turno-browser` or `turno`. */
  program: string;
  /** How a browser subcommand is typed: `turno-browser` or `turno browser`. */
  browser: string;
  /** The word messages put before a subcommand name: "" or "browser ". */
  subject: string;
  /** How a command on one identity is typed: `turno-browser add school`, `turno identity add browser:school`. */
  identity(sub: string, id: string): string;
  /** How a person stores a secret store item that a `keychain:<item>` reference names. */
  secretSet(item: string): string;
  /**
   * How a person deletes a secret store item. Optional, so a turno whose names predate it still
   * fits: `secretRemove` (below) then names turno-browser's own command, which runs where
   * turno-browser is installed globally with its binary on PATH (turno can also load the package
   * from its own install, without that binary).
   */
  secretRemove?(item: string): string;
  /** The secret store in short, where a line has no room for `secretSet` (default: `secretSet("<item>")`). */
  secretStore?: string;
}

/** The names of turno-browser on its own. */
export const STANDALONE_NAMES: CliNames = {
  program: "turno-browser",
  browser: "turno-browser",
  subject: "",
  identity: (sub, id) => `turno-browser ${sub} ${id}`,
  secretSet: (item) => `turno-browser secret set ${item}`,
  secretRemove: (item) => `turno-browser secret remove ${item}`,
};

/** turno's names (`turno browser <cmd>`, `turno identity <cmd> browser:<id>`), from turno-core. */
const TURNO_NAMES: CliNames = CORE_TURNO_NAMES;

/** The command that deletes a secret store item, as `n` types it. */
export function secretRemove(n: CliNames, item: string): string {
  return n.secretRemove?.(item) ?? `turno-browser secret remove ${item}`;
}

/** The names a turno-browser-mcp uses: turno's when turno started it (`BROWSER_NAMES_VAR` is exactly "turno"). */
export function namesFor(env: NodeJS.ProcessEnv): CliNames {
  return env[BROWSER_NAMES_VAR] === "turno" ? TURNO_NAMES : STANDALONE_NAMES;
}

let current: CliNames = STANDALONE_NAMES;

/** The names messages of this process use. */
export function names(): CliNames {
  return current;
}

/**
 * The env a server this process starts or registers needs to name commands as this process
 * does: `BROWSER_NAMES_VAR` when it uses turno's names (compared by value: turno-cli may load its
 * own copy of turno-core), nothing otherwise.
 */
export function namesEnv(): Record<string, string> {
  return current.browser === TURNO_NAMES.browser ? withTurnoNames({}) : {};
}

/** Use `n` for the messages of this process (a host's names); `STANDALONE_NAMES` restores. */
export function useNames(n: CliNames): void {
  current = n;
}
