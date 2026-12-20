import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { browserPaths, turnoRoots } from "turno-core/paths";
import { type ProcTable, killTree, pidAlive, readProcTable, signalProcess } from "turno-core/process";
import { type SecretStore, secretStore } from "turno-core/secrets";
import {
  AGENTS,
  type ExecCommand,
  MCP_AGENTS,
  type McpAgent,
  agentReachable,
  agentServers,
  isTurnoEntry,
  envForFile,
  registrationRecord,
  serverName,
} from "./agent-mcp.js";
import { liveBackground } from "./background-state.js";
import { stopBackground } from "./client.js";
import { flowsDir } from "./flows.js";
import { identityDir, identityStateDir, isValidIdentityId } from "./ids.js";
import {
  type FindOptions,
  endingChromeError,
  findProfileChrome,
  stopChrome,
  usesProfile,
  waitForEndingChrome,
} from "./lifecycle.js";
import { names, secretRemove } from "./names.js";
import { readRuntimeLock, runtimeLockAlive, stopCommand } from "./runtime-lock.js";
import { exportFiles, exportRecord } from "./session-export.js";
import { identitySettingsPath } from "./settings.js";
import { vaultItem, vaultPath } from "./vault.js";

/**
 * Everything `remove` takes off this machine for one identity, planned first (read only, for
 * the confirmation and `--dry-run`), then done and checked:
 *
 * - processes: the identity's background server, the process that holds its runtime lock
 *   (an agent's turno-browser-mcp, a login window), a Chrome on its profile, and every other
 *   turno-browser-mcp started for it. They stop first; when one does not, nothing else is
 *   touched.
 * - MCP entries: the identity's server in each agent that has it (recorded by `init`, or found
 *   in the agent's config file), taken out with the agent's own `mcp remove`. An agent without
 *   one (Cursor), or whose program is not on the PATH, is left with the step to do by hand.
 * - secret store items: the vault's credentials (the sites of its index, read leniently so a
 *   broken index still names them) and the `keychain:` items identity.json references. An item
 *   another identity or turno's mcp.toml also references is kept. Items go through turno-core's
 *   secret store; nothing else reads or writes them.
 * - files: the profile, identity.json, the vault index, the state folder (runtime state,
 *   recordings, the Camoufox profile), saved flows, and the session exports it wrote that are
 *   still where it wrote them.
 *
 * What it cannot check is said, never skipped. Each of these goes under `left` with `unchecked`,
 * so the removal is not complete and the exit code says so:
 * - an agent config file it cannot read or parse, and a Codex config.toml that names the server
 *   in a form it does not read, or whose command or args for it cannot be read;
 * - a registration in a file the agent's own command does not change;
 * - a file that names what else to remove, when it is there and cannot be read (kept): identity.json
 *   and the vault index (the secret store items), a half-written copy of the vault index, and the
 *   records of agent registrations and session exports (with the state folder that holds them);
 * - the identities folder, when it cannot be listed (half-written copies are not looked for);
 * - a recorded session export that cannot be read (kept);
 * - a `keychain:` item another identity's identity.json or turno's mcp.toml may use, when that
 *   file cannot be read or the identities folder cannot be listed (kept);
 * - a turno-browser-mcp for the identity whose environment cannot be read (every one other than
 *   the background server and the one that holds the identity, on Windows).
 *
 * Its limits: the vault's credentials are found by the sites the index names, since the secret
 * store offers no listing by prefix, so a credential whose site no index names is not found; and
 * the session exports are the ones recorded (since 0.9.0) and still where they were written.
 *
 * Chrome's own cookie key ("Chrome Safe Storage", used with identity.json `"keychain": "system"`)
 * is shared by every Chrome profile of the machine, the person's own Chrome included, so it is
 * kept and said so.
 */

type RemovalKind = "process" | "mcp" | "keychain" | "path";

/** One thing `remove` deletes, keeps, or could not delete. */
export interface RemovalItem {
  kind: RemovalKind;
  /** What it is, in a few words: "profile", "background server", "vault credential of github". */
  what: string;
  path?: string;
  /** A secret store item name (without `keychain:`). */
  item?: string;
  pid?: number;
  agent?: McpAgent;
  server?: string;
  /** The agent's config file. */
  file?: string;
  /** The command that removes it (an agent's `mcp remove`), or the step to do by hand. */
  command?: string;
  /** Why it is kept, or why it is still here. */
  reason?: string;
  /** What went wrong while deleting it. */
  error?: string;
  /** In `left`: it may or may not be there, because remove could not read what would tell. */
  unchecked?: boolean;
}

export interface RemovalPlan {
  id: string;
  /** False when nothing of the identity is on this machine. */
  exists: boolean;
  /** In the order they go: processes, MCP entries, secret store items, files. */
  items: RemovalItem[];
  /** Kept on purpose, with the reason. */
  kept: RemovalItem[];
  /**
   * What remove does not take out here, each with the reason and the step by hand: an item it
   * cannot do (no secret store, no agent program, Cursor's entry), and the `unchecked` ones.
   */
  left: RemovalItem[];
}

export interface RemovalReport {
  deleted: RemovalItem[];
  failed: RemovalItem[];
  /** Still on this machine after the check, with the reason and the step that removes it. */
  left: RemovalItem[];
  kept: RemovalItem[];
  /** True when the check found nothing of the identity left. */
  complete: boolean;
}

export interface RemovalOptions {
  env?: NodeJS.ProcessEnv;
  /** The secret store (tests pass a fake); default: this machine's, null for none. */
  store?: SecretStore | null;
  /** Runs an agent's `mcp remove`. */
  exec: ExecCommand;
  /** The process table (tests pass one); default: `ps`. */
  procTable?: () => ProcTable | undefined;
  /** How long a process gets after SIGTERM before SIGKILL. */
  graceMs?: number;
  /** How the wait for an ended Chrome reads the profile on Windows (tests pass a process table). */
  profileReads?: FindOptions & { waitMs?: number };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The `keychain:<item>` references in one identity.json's text. */
function keychainRefs(text: string): string[] {
  return [...new Set([...text.matchAll(/"keychain:([^"\\]+)"/g)].map((m) => m[1]!))].sort();
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Why a file that is there cannot be read; undefined when it reads or is not there. */
function readError(file: string): string | undefined {
  try {
    readFileSync(file);
    return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? undefined : (err as Error).message;
  }
}

/** True unless the path is gone: an error other than "not there" counts as still there. */
function pathRemains(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** Which setting names each reference, for the plan: proxy.password, act.key... */
function refOwners(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return out;
  }
  const walk = (node: unknown, path: string) => {
    if (typeof node === "string" && node.startsWith("keychain:")) out.set(node.slice(9), path);
    else if (typeof node === "object" && node !== null)
      for (const [k, child] of Object.entries(node)) walk(child, path ? `${path}.${k}` : k);
  };
  walk(v, "");
  return out;
}

/**
 * The sites of the vault index and its half-written copies, also from an index too broken to
 * load: what its items are named after. `unreadable` lists the copies that are there and cannot
 * be read (the index itself is checked apart).
 */
function vaultSites(id: string, env: NodeJS.ProcessEnv): { sites: string[]; unreadable: [string, string][] } {
  const files = [vaultPath(id, env), ...leftoverTemps(id, env).files.filter((f) => f.includes(".vault.json."))];
  const sites = new Set<string>();
  const unreadable: [string, string][] = [];
  for (const file of files) {
    const text = readText(file);
    if (text === undefined) {
      const error = readError(file);
      if (error !== undefined && file !== vaultPath(id, env)) unreadable.push([file, error]);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const listed =
      typeof parsed === "object" && parsed !== null && typeof (parsed as { sites?: unknown }).sites === "object"
        ? Object.keys((parsed as { sites: object }).sites)
        : [...text.matchAll(/"([a-z0-9][a-z0-9._-]{0,62})"\s*:\s*\{\s*"origins"/g)].map((m) => m[1]!);
    for (const site of listed) if (/^[a-z0-9][a-z0-9._-]{0,62}$/.test(site)) sites.add(site);
  }
  return { sites: [...sites].sort(), unreadable };
}

/** The names in `dir`, none when it is not there; `error` when it is there and cannot be listed. */
function listDir(dir: string): { names: string[]; error?: string } {
  try {
    return { names: readdirSync(dir) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { names: [] } : { names: [], error: (err as Error).message };
  }
}

/**
 * Half-written `<id>.json.<pid>.tmp` and `<id>.vault.json.<pid>.tmp` files an interrupted write
 * left; `error` when the identities folder cannot be listed.
 */
function leftoverTemps(id: string, env: NodeJS.ProcessEnv): { files: string[]; error?: string } {
  const dir = browserPaths(env).identitiesDir;
  const own = new RegExp(`^${escapeRegExp(id)}(\\.vault)?\\.json\\.\\d+\\.tmp$`);
  const { names: found, error } = listDir(dir);
  return { files: found.filter((f) => own.test(f)).map((f) => join(dir, f)), ...(error ? { error } : {}) };
}

/**
 * Who else references a secret store item: other identities, and turno's mcp.toml; `unknown`
 * names, each with why, the ones whose file is there and cannot be read, and other identities
 * when their folder cannot be listed.
 */
function otherUsers(item: string, id: string, env: NodeJS.ProcessEnv): { users: string[]; unknown: string[] } {
  const users: string[] = [];
  const unknown: string[] = [];
  const listing = listDir(browserPaths(env).identitiesDir);
  if (listing.error) unknown.push("another identity (the identities folder cannot be listed)");
  const others = listing.names
    .filter((f) => f.endsWith(".json") && !f.endsWith(".vault.json"))
    .map((f) => f.slice(0, -".json".length))
    .filter((other) => other !== id && isValidIdentityId(other));
  for (const other of others.sort()) {
    const file = identitySettingsPath(other, env);
    const text = readText(file);
    if (text === undefined && readError(file) !== undefined)
      unknown.push(`identity "${other}" (its file cannot be read)`);
    else if (text && keychainRefs(text).includes(item)) users.push(`identity "${other}"`);
  }
  const manifestFile = join(turnoRoots(env).config, "mcp.toml");
  const manifest = readText(manifestFile);
  if (manifest === undefined && readError(manifestFile) !== undefined)
    unknown.push("turno's mcp.toml (it cannot be read)");
  else if (manifest && new RegExp(`keychain:${escapeRegExp(item)}(?![A-Za-z0-9._/-])`).test(manifest))
    users.push("turno's mcp.toml");
  return { users, unknown };
}

/**
 * The variables of a running process that place turno's data folder, read where the system lets
 * a user read them for their own processes (`/proc/<pid>/environ` on Linux, `ps -E` on macOS).
 * Undefined when they cannot be read.
 */
function processDataEnv(pid: number): NodeJS.ProcessEnv | undefined {
  const keys = ["HOME", "XDG_DATA_HOME", "TURNO_DATA_DIR"];
  try {
    if (process.platform === "linux") {
      const env: NodeJS.ProcessEnv = {};
      for (const pair of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
        const at = pair.indexOf("=");
        if (at > 0 && keys.includes(pair.slice(0, at))) env[pair.slice(0, at)] = pair.slice(at + 1);
      }
      return env.HOME ? env : undefined;
    }
    if (process.platform !== "darwin") return undefined;
    const text = execFileSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
      timeout: 5000,
    });
    const env: NodeJS.ProcessEnv = {};
    for (const m of text.matchAll(/(?:^|\s)(HOME|XDG_DATA_HOME|TURNO_DATA_DIR)=(\S*)/g)) env[m[1]!] = m[2]!;
    return env.HOME ? env : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The turno-browser-mcp processes started for the identity: `--identity <id>` on their command
 * line, and turno's data folder where this one's is (the same id under another HOME or
 * TURNO_DATA_DIR is another identity). One whose variables cannot be read is `unknown`.
 */
function identityServers(
  table: ProcTable | undefined,
  id: string,
  env: NodeJS.ProcessEnv,
): { pids: number[]; unknown: number[] } {
  const pids: number[] = [];
  const unknown: number[] = [];
  if (!table) return { pids, unknown };
  const ours = browserPaths(env).identitiesDir;
  for (const p of table.values()) {
    if (p.pid === process.pid) continue;
    // Windows separates with backslashes and quotes a path with a space in it.
    const words = p.command.split(/\s+/).map((w) => w.replace(/^"|"$/g, ""));
    if (
      !words.some(
        (w) => /(^|[\\/])turno-browser-mcp(\.cmd)?$/i.test(w) || /turno-browser[\\/]dist[\\/]bin[\\/]mcp\.js$/.test(w),
      )
    )
      continue;
    const at = words.indexOf("--identity");
    const given = at >= 0 ? words[at + 1] : words.find((w) => w.startsWith("--identity="))?.slice(11);
    if (given !== id && given !== `browser:${id}`) continue;
    const theirs = processDataEnv(p.pid);
    if (!theirs) unknown.push(p.pid);
    else if (browserPaths(theirs).identitiesDir === ours) pids.push(p.pid);
  }
  return { pids, unknown };
}

/** A turno-browser-mcp for the identity's id whose data folder cannot be told: left to the person. */
function unknownServer(pid: number): RemovalItem {
  return {
    kind: "process",
    what: "turno-browser-mcp started with the identity's id",
    pid,
    command: stopCommand(pid),
    reason:
      "its environment cannot be read, so it is not known whether it uses this identity or one of the same id in another data folder",
    unchecked: true,
  };
}

/** The processes of the identity that run now: what has to stop before anything is deleted. */
function processItems(
  id: string,
  env: NodeJS.ProcessEnv,
  table: ProcTable | undefined,
): { items: RemovalItem[]; left: RemovalItem[] } {
  const out: RemovalItem[] = [];
  const seen = new Set<number>();
  const add = (pid: number, what: string) => {
    if (seen.has(pid)) return;
    seen.add(pid);
    out.push({ kind: "process", what, pid });
  };
  const background = liveBackground(id, env);
  if (background) add(background.pid, "background server");
  const lock = readRuntimeLock(id, env);
  if (lock && runtimeLockAlive(lock)) {
    // A lock whose pid the system gave to another program since is stale, not a holder.
    const command = table?.get(lock.nodePid)?.command;
    if (command === undefined || /turno|mcp\.js/.test(command))
      add(
        lock.nodePid,
        lock.holder === "mcp" ? "turno-browser-mcp that holds the identity" : `${names().browser} ${lock.holder}`,
      );
  }
  const chrome = findProfileChrome(identityDir(id, env), table ? { table } : {});
  if (chrome) add(chrome.pid, "Chrome on the profile");
  const servers = identityServers(table, id, env);
  for (const pid of servers.pids) add(pid, "turno-browser-mcp started for the identity");
  return { items: out, left: servers.unknown.filter((pid) => !seen.has(pid)).map(unknownServer) };
}

/**
 * Each agent with the identity's server: recorded by init, or found in the agent's file. A file
 * that cannot be read or parsed, unless its text shows the server's name is not in it, and an
 * entry in a file the agent's own command does not change, go under `left`.
 */
function mcpItems(id: string, env: NodeJS.ProcessEnv): { items: RemovalItem[]; left: RemovalItem[] } {
  const server = serverName(id);
  const files = new Map<string, { agent: McpAgent; file: string }>();
  for (const r of registrationRecord(id, env).registrations)
    files.set(`${r.agent}\0${r.file}`, { agent: r.agent, file: r.file });
  for (const agent of MCP_AGENTS) {
    const file = AGENTS[agent].file(env);
    files.set(`${agent}\0${file}`, { agent, file });
  }
  const items: RemovalItem[] = [];
  const left: RemovalItem[] = [];
  for (const { agent, file } of files.values()) {
    const info = AGENTS[agent];
    const base: RemovalItem = { kind: "mcp", what: `${info.label}'s MCP server ${server}`, agent, server, file };
    const byHand = `delete the "${server}" entry from ${file}`;
    const found = agentServers(agent, env, file);
    if (found.error) {
      // Only text that cannot hold the entry rules it out: no key quoted with the server's name.
      const text = readText(file);
      if (text !== undefined && !new RegExp(`["']${escapeRegExp(server)}["']`).test(text)) continue;
      left.push({
        ...base,
        command: byHand,
        reason: `could not read the file: ${found.error}; so it is not known whether it has the entry`,
        unchecked: true,
      });
      continue;
    }
    if (!found.entries.some((e) => e.server === server)) {
      // A config.toml names the server in a form not read here (an array over several lines, say).
      const text = info.format === "toml" ? readText(file) : undefined;
      if (text !== undefined && new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(server)}(?![A-Za-z0-9_-])`).test(text))
        left.push({
          ...base,
          command: byHand,
          reason: `the file names ${server}, but not in a form remove reads; so it is not known whether it has the entry`,
          unchecked: true,
        });
      continue;
    }
    // Only turno's own entry: a server of the same name that runs something else is not removed.
    if (!found.entries.some((e) => e.server === server && isTurnoEntry(e))) {
      // What it runs could not be read, so it may be turno's.
      if (found.entries.some((e) => e.server === server && e.unread))
        left.push({
          ...base,
          command: byHand,
          reason: `what ${server} runs could not be read; so it is not known whether it is turno's entry`,
          unchecked: true,
        });
      continue;
    }
    const words = info.remove?.(server);
    const agentEnv = envForFile(agent, file, env);
    const prefix = !agentEnv || agentEnv === env || !info.homeEnv ? "" : `${info.homeEnv}=${agentEnv[info.homeEnv]} `;
    const item: RemovalItem = { ...base, command: words && agentEnv ? `${prefix}${words.join(" ")}` : byHand };
    if (!words) left.push({ ...item, reason: `${info.label} has no command that removes it` });
    else if (!agentEnv)
      left.push({
        ...item,
        reason: `${info.label}'s own command changes ${info.file(env)}, not this file, which init recorded`,
        unchecked: true,
      });
    else if (!agentReachable(agent, env))
      left.push({ ...item, reason: `${info.program} is not on the PATH, so ${info.label} cannot be reached` });
    else items.push(item);
  }
  return { items, left };
}

/** Plan the removal of `id`: nothing is changed. */
export async function planRemoval(id: string, options: RemovalOptions): Promise<RemovalPlan> {
  const env = options.env ?? process.env;
  const table = (options.procTable ?? readProcTable)();
  const items: RemovalItem[] = [];
  const kept: RemovalItem[] = [];
  const left: RemovalItem[] = [];

  const processes = processItems(id, env, table);
  items.push(...processes.items);
  left.push(...processes.left);
  const mcp = mcpItems(id, env);
  items.push(...mcp.items);
  left.push(...mcp.left);

  // The files that name what else to remove: one that is there and cannot be read is kept,
  // since deleting it would lose the names of what it would have let remove find. The records in
  // the state folder keep the state folder too.
  const unreadable = new Set<string>();
  const state = identityStateDir(id, env);
  const registrations = registrationRecord(id, env);
  const exportsRecord = exportRecord(id, env);
  const vault = vaultSites(id, env);
  for (const [path, what, error, lost, keep] of [
    [
      identitySettingsPath(id, env),
      "identity.json",
      readError(identitySettingsPath(id, env)),
      "the keychain: items it references could not be found; it is kept",
      undefined,
    ],
    [
      vaultPath(id, env),
      "vault index",
      readError(vaultPath(id, env)),
      "the vault's credentials, named after its sites, could not be found; it is kept",
      undefined,
    ],
    ...vault.unreadable.map(
      ([file, error]) =>
        [
          file,
          "half-written vault index",
          error,
          "the vault's credentials it may name could not be found; it is kept",
          undefined,
        ] as const,
    ),
    [
      registrations.file,
      "record of agent registrations (agents.json)",
      registrations.error,
      "the agent config files it names were not looked in; it is kept, with the state folder that holds it",
      state,
    ],
    [
      exportsRecord.file,
      "record of session exports (exports.json)",
      exportsRecord.error,
      "the session exports it names could not be found; it is kept, with the state folder that holds it",
      state,
    ],
  ] as const) {
    if (error === undefined) continue;
    unreadable.add(path);
    if (keep) unreadable.add(keep);
    left.push({
      kind: "path",
      what,
      path,
      reason: `it could not be read (${error}), so ${lost}`,
      command: `make ${path} readable, then run remove again`,
      unchecked: true,
    });
  }
  const exports = exportFiles(id, env);
  for (const { file, error } of exports.unreadable) {
    unreadable.add(file);
    left.push({
      kind: "path",
      what: "session export",
      path: file,
      reason: `it could not be read (${error}), so it is not known whether it still holds the session; it is kept`,
      command: `delete ${file} if it is the export`,
      unchecked: true,
    });
  }
  const temps = leftoverTemps(id, env);
  const identities = browserPaths(env).identitiesDir;
  // Not a sign that the identity exists: the folder holds every identity's files.
  const unlisted: RemovalItem | undefined = temps.error
    ? {
        kind: "path",
        what: "identities folder",
        path: identities,
        reason: `it could not be listed (${temps.error}), so half-written copies of identity.json and the vault index were not looked for`,
        command: `make ${identities} readable, then run remove again`,
        unchecked: true,
      }
    : undefined;
  if (unlisted) left.push(unlisted);

  // Secret store items: the vault's, then the ones identity.json references.
  const settingsText = readText(identitySettingsPath(id, env));
  const owners = settingsText ? refOwners(settingsText) : new Map<string, string>();
  const secrets: RemovalItem[] = vault.sites.map((site) => ({
    kind: "keychain" as const,
    what: `vault credential of ${site}`,
    item: vaultItem(id, site),
  }));
  for (const item of settingsText ? keychainRefs(settingsText) : []) {
    const what = `${owners.get(item) ?? "identity.json"} secret`;
    const { users, unknown } = otherUsers(item, id, env);
    if (users.length) kept.push({ kind: "keychain", what, item, reason: `also used by ${users.join(", ")}` });
    else if (unknown.length)
      left.push({
        kind: "keychain",
        what,
        item,
        reason: `kept: could not check whether ${unknown.join(" or ")} uses it`,
        command: `${secretRemove(names(), item)}, once nothing else uses it`,
        unchecked: true,
      });
    else secrets.push({ kind: "keychain", what, item });
  }
  if (secrets.length) {
    const store = options.store === undefined ? secretStore(env) : options.store;
    if (!store)
      left.push(
        ...secrets.map((s) => ({
          ...s,
          reason: "this machine has no secret store to check it in (Keychain or secret-tool)",
        })),
      );
    else
      for (const s of secrets) {
        // A lookup of the item's attributes, never its value. An error still plans the delete,
        // which then says what went wrong.
        const has = await store.has(s.item!).catch(() => true);
        if (has) items.push(s);
      }
  }
  if (/"keychain"\s*:\s*"system"/.test(settingsText ?? ""))
    kept.push({
      kind: "keychain",
      what: "Chrome's cookie key",
      item: "Chrome Safe Storage",
      reason:
        'identity.json "keychain": "system" uses the key every Chrome profile of this machine shares, your own Chrome included',
    });

  // Files.
  const paths: [string, string][] = [
    [identityDir(id, env), "profile (cookies, saved sign-ins)"],
    [identitySettingsPath(id, env), "identity.json"],
    [vaultPath(id, env), "vault index"],
    [identityStateDir(id, env), "state folder (runtime state, recordings)"],
    [flowsDir(id, env), "saved flows"],
    ...temps.files.map((f): [string, string] => [f, "half-written settings file"]),
    ...exports.files.map((f): [string, string] => [f, "session export"]),
  ];
  for (const [path, what] of paths)
    if (!unreadable.has(path) && pathRemains(path)) items.push({ kind: "path", what, path });

  // An agent file, a process or the identities folder remove cannot read is not a sign that the
  // identity exists.
  const found = left.some((l) => l !== unlisted && (!l.unchecked || l.kind === "path"));
  return { id, exists: items.length > 0 || found, items, kept, left };
}

/**
 * Windows: the error for a Chrome that has ended and still holds the identity's profile once the
 * wait for it ran out (`waitForEndingChrome`), else undefined; undefined at once on every other
 * system. Only an ended Chrome counts: the profile's lock on macOS and Linux names a pid that may
 * now be another process, and a running Chrome was stopped with the identity's processes.
 */
async function endingChromeHolds(
  id: string,
  env: NodeJS.ProcessEnv,
  reads: FindOptions & { waitMs?: number } = {},
): Promise<string | undefined> {
  if ((reads.platform ?? process.platform) !== "win32") return undefined;
  const dir = identityDir(id, env);
  await waitForEndingChrome(dir, reads);
  return endingChromeError(id, dir, reads);
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (pidAlive(pid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

async function stopProcess(id: string, item: RemovalItem, env: NodeJS.ProcessEnv, graceMs: number): Promise<void> {
  const pid = item.pid!;
  if (item.what === "background server") {
    await stopBackground(id, { env, timeoutMs: graceMs });
    if (!(await waitGone(pid, 1000))) throw new Error(`pid ${pid} is still running`);
    return;
  }
  if (item.what === "Chrome on the profile") {
    const chrome = findProfileChrome(identityDir(id, env));
    if (chrome && (await stopChrome(chrome, { graceMs })) === "survived") throw new Error(`pid ${pid} did not stop`);
    return;
  }
  if (process.platform === "win32") {
    // No SIGTERM on Windows: end the server with its tree, its Chrome included.
    killTree(pid, true, "win32");
  } else {
    signalProcess(pid, "SIGTERM");
    if (await waitGone(pid, graceMs)) return;
    signalProcess(pid, "SIGKILL");
  }
  if (!(await waitGone(pid, 5000))) throw new Error(`pid ${pid} did not stop`);
}

const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

/** Do the plan, then check what is still there. */
export async function runRemoval(plan: RemovalPlan, options: RemovalOptions): Promise<RemovalReport> {
  const env = options.env ?? process.env;
  const id = plan.id;
  const graceMs = options.graceMs ?? 10_000;
  const deleted: RemovalItem[] = [];
  const failed: RemovalItem[] = [];
  const left: RemovalItem[] = [...plan.left];
  const kept = [...plan.kept];
  // A process remove could not tell apart is looked for again by the check, which sees it if it still runs.
  const unknownPlanned = (l: RemovalItem) => l.kind === "process" && l.unchecked;
  const done = (item: RemovalItem) => deleted.push(item);
  const broke = (item: RemovalItem, err: unknown) =>
    failed.push({ ...item, error: (err as Error).message ?? String(err) });

  // 1. Processes: nothing else goes while one of them still runs.
  for (const item of plan.items.filter((i) => i.kind === "process")) {
    try {
      await stopProcess(id, item, env, graceMs);
      done(item);
    } catch (err) {
      broke(item, err);
    }
  }
  // On Windows a Chrome stopped above may have ended and still hold the profile's lockfile while
  // it goes: deleting the profile then would leave it half gone. Wait for it, as a launch does (up
  // to a minute); when it still holds the profile, nothing else goes either.
  const held =
    failed.length || !plan.items.some((i) => i.kind === "path")
      ? undefined
      : await endingChromeHolds(id, env, options.profileReads);
  // When one did not stop, nothing else goes, and the check below still looks at what was done.
  let store: SecretStore | null | undefined;
  if (failed.length || held)
    for (const item of plan.items.filter((i) => i.kind !== "process"))
      left.push({ ...item, reason: `not removed: ${held ?? "a process of the identity did not stop"}` });
  else {
    // 2. The agents' MCP entries, with each agent's own command.
    for (const item of plan.items.filter((i) => i.kind === "mcp")) {
      const agent = item.agent!;
      const agentEnv = envForFile(agent, item.file!, env) ?? env;
      const [bin, ...rest] = AGENTS[agent].remove!(item.server!);
      const result = await options.exec(bin!, rest, agentEnv);
      const after = agentServers(agent, env, item.file!);
      const still = after.error !== undefined || after.entries.some((e) => e.server === item.server);
      if (!still) done(item);
      else
        failed.push({
          ...item,
          error: `${bin} ended with code ${result.code}${result.output ? `: ${lastLine(result.output)}` : ""}${
            after.error ? `; then the file could not be read (${after.error})` : ""
          }`,
        });
    }

    // 3. Secret store items.
    const secrets = plan.items.filter((i) => i.kind === "keychain");
    store = secrets.length ? (options.store === undefined ? secretStore(env) : options.store) : undefined;
    for (const item of secrets) {
      try {
        if (!store) throw new Error("no secret store");
        await store.remove(item.item!);
        done(item);
      } catch (err) {
        broke(item, err);
      }
    }

    // 4. Files.
    for (const item of plan.items.filter((i) => i.kind === "path")) {
      try {
        rmSync(item.path!, { recursive: true, force: true });
        done(item);
      } catch (err) {
        broke(item, err);
      }
    }
  }

  // The check: anything that is still there moves from deleted to left, and a failed item that
  // is gone after all moves to deleted. What cannot be read counts as still there.
  const table = (options.procTable ?? readProcTable)();
  const remains = async (item: RemovalItem): Promise<boolean> => {
    switch (item.kind) {
      case "path":
        return pathRemains(item.path!);
      case "process":
        return pidAlive(item.pid!);
      case "mcp": {
        const found = agentServers(item.agent!, env, item.file!);
        return found.error !== undefined || found.entries.some((e) => e.server === item.server);
      }
      case "keychain":
        return store ? await store.has(item.item!).catch(() => true) : true;
    }
  };
  const verified: RemovalItem[] = [];
  for (const item of deleted) {
    if (await remains(item)) left.push({ ...item, reason: "still there after it was deleted" });
    else verified.push(item);
  }
  const stillFailed: RemovalItem[] = [];
  for (const item of failed) {
    if (await remains(item)) stillFailed.push(item);
    else {
      const { error: _error, ...gone } = item;
      verified.push(gone);
    }
  }
  const profile = identityDir(id, env);
  const servers = identityServers(table, id, env);
  // Without a process table the check cannot look again, so what the plan could not tell apart stays.
  const checked = table ? left.filter((l) => !unknownPlanned(l)) : [...left];
  const stray = table
    ? [...table.values()].filter(
        (p) => p.pid !== process.pid && (usesProfile(p.command, profile) || servers.pids.includes(p.pid)),
      )
    : [];
  for (const p of stray)
    if (!checked.some((l) => l.pid === p.pid))
      checked.push({
        kind: "process",
        what: "a process of the identity",
        pid: p.pid,
        reason: "still running",
        command: stopCommand(p.pid),
      });
  for (const pid of servers.unknown) if (!checked.some((l) => l.pid === pid)) checked.push(unknownServer(pid));
  return {
    deleted: verified,
    failed: stillFailed,
    left: checked,
    kept,
    complete: stillFailed.length === 0 && checked.length === 0,
  };
}
