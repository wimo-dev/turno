import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { browserPaths, envValue, findOnPath, replaceFileSync } from "turno-core/paths";
import { namesEnv } from "./names.js";
import { identityStateDir } from "./ids.js";

/**
 * Where each coding agent keeps the MCP servers turno-browser gives it, and the agent's own
 * commands that add and remove one. `setup` prints them, `init --yes` runs the add command,
 * `remove` runs the remove command, and `doctor` and `status` read the agents' config files to
 * see which identities each agent has. The files are only ever read here: every change goes
 * through the agent's own command, so its format stays the agent's business.
 *
 * `init` also records each registration it made (or found) in the identity's state folder
 * (`agents.json`), so `remove` knows where to take the identity's server out even when the
 * agent's file has moved.
 */

export const MCP_AGENTS = ["claude-code", "codex", "cursor", "copilot", "gemini", "antigravity"] as const;
export type McpAgent = (typeof MCP_AGENTS)[number];

interface AgentInfo {
  label: string;
  /** The agent's program, whose `mcp add` and `mcp remove` change its config. */
  program?: string;
  /** The user-wide config file the agent keeps its MCP servers in. */
  file(env: NodeJS.ProcessEnv): string;
  format: "json" | "toml";
  /** The variable that moves the agent's config folder (and so `file`), when it has one. */
  homeEnv?: string;
  /** The command that adds a stdio server, as words. */
  add?(server: string, command: string, args: readonly string[]): string[];
  /** The command that removes it, as words. */
  remove?(server: string): string[];
  /**
   * The command that turns a server marked `"disabled": true` back on, as words. Only for an agent
   * known to read that key: in any other agent's file the key is ignored.
   */
  enable?(server: string): string[];
}

const home = (env: NodeJS.ProcessEnv) => browserPaths(env).home;

export const AGENTS: Readonly<Record<McpAgent, AgentInfo>> = {
  "claude-code": {
    label: "Claude Code",
    program: "claude",
    // User scope lives in .claude.json, in CLAUDE_CONFIG_DIR when a launcher sets one.
    file: (env) => join(env.CLAUDE_CONFIG_DIR || home(env), ".claude.json"),
    format: "json",
    homeEnv: "CLAUDE_CONFIG_DIR",
    add: (server, command, args) => ["claude", "mcp", "add", "--scope", "user", server, "--", command, ...args],
    remove: (server) => ["claude", "mcp", "remove", "--scope", "user", server],
  },
  codex: {
    label: "Codex",
    program: "codex",
    file: (env) => join(env.CODEX_HOME || join(home(env), ".codex"), "config.toml"),
    format: "toml",
    homeEnv: "CODEX_HOME",
    add: (server, command, args) => ["codex", "mcp", "add", server, "--", command, ...args],
    remove: (server) => ["codex", "mcp", "remove", server],
  },
  cursor: {
    label: "Cursor",
    file: (env) => join(home(env), ".cursor", "mcp.json"),
    format: "json",
  },
  copilot: {
    label: "GitHub Copilot CLI",
    program: "copilot",
    file: (env) => join(home(env), ".copilot", "mcp-config.json"),
    format: "json",
    add: (server, command, args) => ["copilot", "mcp", "add", server, "--", command, ...args],
    remove: (server) => ["copilot", "mcp", "remove", server],
  },
  gemini: {
    label: "Gemini CLI",
    program: "gemini",
    file: (env) => join(home(env), ".gemini", "settings.json"),
    format: "json",
    add: (server, command, args) => ["gemini", "mcp", "add", "-s", "user", server, command, "--", ...args],
    remove: (server) => ["gemini", "mcp", "remove", "-s", "user", server],
  },
  antigravity: {
    label: "Antigravity CLI",
    program: "agy",
    // agy's `mcp add` has no scope: it always writes this user-wide file.
    file: (env) => join(home(env), ".gemini", "config", "mcp_config.json"),
    format: "json",
    add: (server, command, args) => ["agy", "mcp", "add", server, "--", command, ...args],
    remove: (server) => ["agy", "mcp", "remove", server],
    enable: (server) => ["agy", "mcp", "enable", server],
  },
};

/** The name of an identity's server in every agent's config. */
export function serverName(id: string): string {
  return `browser-${id}`;
}

/**
 * The environment the agent's commands need to change `file`: the same one, or with the
 * agent's home variable pointing at the folder of `file` when it is not where `env` puts it
 * (a registration made under a launcher that set CLAUDE_CONFIG_DIR). Undefined when no
 * variable can point the agent there.
 */
export function envForFile(agent: McpAgent, file: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  const info = AGENTS[agent];
  if (info.file(env) === file) return env;
  if (!info.homeEnv) return undefined;
  const moved = { ...env, [info.homeEnv]: dirname(file) };
  return info.file(moved) === file ? moved : undefined;
}

/** True when the agent's program is on the PATH, so its own commands can run. */
export function agentReachable(agent: McpAgent, env: NodeJS.ProcessEnv): boolean {
  const program = AGENTS[agent].program;
  return program !== undefined && Boolean(findOnPath(program, env));
}

/** One MCP server in an agent's config file. */
export interface McpEntry {
  agent: McpAgent;
  server: string;
  file: string;
  transport?: "remote" | "gateway";
  command?: string;
  args?: string[];
  /** Its environment's string values, as the config sets them. */
  env?: Record<string, string>;
  /** A value that tells what it runs could not be read (a Codex array over several lines). */
  unread?: true;
  /** The entry says `"disabled": true` to an agent that reads it (`enable`): the command that turns it on. */
  enableWith?: string[];
}

/** The servers of one agent's config file; `error` when the file exists and cannot be read. */
export interface AgentServers {
  agent: McpAgent;
  file: string;
  entries: McpEntry[];
  error?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function stringList(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((a) => typeof a === "string") ? (v as string[]) : undefined;
}

/** A TOML value of the kinds an `[mcp_servers.<name>]` table holds: a string or a list of strings. */
function tomlValue(text: string): unknown {
  const t = text.trim();
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1);
  if (t.startsWith("[")) {
    try {
      return JSON.parse(t.replace(/'([^']*)'/g, (_m, s: string) => JSON.stringify(s)).replace(/,\s*\]$/, "]"));
    } catch {
      return undefined;
    }
  }
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/**
 * JSON with comments and trailing commas taken out, outside strings. Gemini CLI reads its
 * settings.json with comments (strip-json-comments); Claude Code, Cursor and GitHub Copilot CLI
 * write plain JSON. Reading leniently only finds more of what is in a file, never less.
 */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      const from = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(from, i + 1);
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 1;
      out += " ";
    } else if (ch === ",") {
      // A comma followed only by blanks and comments before } or ] is a trailing one.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j]!)) j++;
        if (text.startsWith("//", j)) while (j < text.length && text[j] !== "\n") j++;
        else if (text.startsWith("/*", j)) {
          const close = text.indexOf("*/", j + 2);
          j = close < 0 ? text.length : close + 2;
        } else break;
      }
      if (text[j] !== "}" && text[j] !== "]") out += ch;
    } else out += ch;
  }
  return JSON.parse(out);
}

/** `text` cut at each `sep` that is outside quotes, brackets and braces. */
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

/** The parts of a TOML key (`a."b.c".'d'` is a, b.c and d); undefined when it is not one. */
function tomlKey(text: string): string[] | undefined {
  const keys: string[] = [];
  for (const part of splitTop(text, ".")) {
    const t = part.trim();
    if (/^[A-Za-z0-9_-]+$/.test(t)) keys.push(t);
    else if (/^'[^']*'$/.test(t)) keys.push(t.slice(1, -1));
    else if (/^"(?:[^"\\]|\\.)*"$/.test(t)) {
      try {
        keys.push(JSON.parse(t) as string);
      } catch {
        return undefined;
      }
    } else return undefined;
  }
  return keys;
}

/** A `key = value` line split at its first `=` outside quotes. */
function tomlPair(line: string): [string, string] | undefined {
  const [key, ...rest] = splitTop(line, "=");
  return rest.length ? [key!, rest.join("=")] : undefined;
}

/** The keys of an inline table (`{ command = "x", args = ["y"] }`); undefined when it is not one on this line. */
function tomlInline(text: string): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  const t = text.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return undefined;
  for (const part of splitTop(t.slice(1, -1), ",")) {
    const pair = tomlPair(part);
    const key = pair && tomlKey(pair[0]);
    // A server written inline may nest its env: `{ command = "...", env = { K = "v" } }`.
    if (key?.length === 1) out[key[0]!] = pair![1].trim().startsWith("{") ? tomlInline(pair![1]) : tomlValue(pair![1]);
  }
  return out;
}

/** The keys of a server whose value tells what it runs. */
const RUN_KEYS = ["command", "args", "url", "env"];

/**
 * The servers under `mcp_servers` in a Codex config.toml, with their command and args, in each
 * way TOML lets a file write them: `[mcp_servers.<name>]` tables, dotted keys
 * (`mcp_servers.<name>.command = ...`, or `<name>.command` under `[mcp_servers]`) and inline
 * tables (`<name> = { command = ... }`). A `command` or `args` value not read here (an array
 * spread over several lines) marks its server in `unread`.
 */
function tomlServers(text: string): { servers: Map<string, Record<string, unknown>>; unread: Set<string> } {
  const out = new Map<string, Record<string, unknown>>();
  const unread = new Set<string>();
  const server = (name: string) => out.get(name) ?? out.set(name, {}).get(name)!;
  let table: string[] | undefined = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      // An array of tables ([[...]]) holds no server.
      const m = /^\[([^[].*)\]\s*(?:#.*)?$/.exec(line);
      table = m ? tomlKey(m[1]!) : undefined;
      if (table?.[0] === "mcp_servers" && table.length >= 2) server(table[1]!);
      continue;
    }
    const pair = tomlPair(line);
    const key = pair && tomlKey(pair[0]);
    if (!table || !key) continue;
    const path = [...table, ...key];
    if (path[0] !== "mcp_servers" || path.length < 2) continue;
    const value = pair![1].replace(/\s+#.*$/, "");
    const entry = server(path[1]!);
    if (path.length === 2) {
      const inline = tomlInline(value);
      if (!inline || RUN_KEYS.some((k) => k in inline && inline[k] === undefined)) unread.add(path[1]!);
      Object.assign(entry, inline);
    } else if (path.length === 3) {
      entry[path[2]!] = path[2] === "env" ? tomlInline(value) : tomlValue(value);
      if (RUN_KEYS.includes(path[2]!) && entry[path[2]!] === undefined) unread.add(path[1]!);
    } else if (path.length === 4 && path[2] === "env") {
      // `[mcp_servers.<name>.env]` or `env.<KEY> = ...`.
      entry.env = { ...(isObject(entry.env) ? entry.env : {}), [path[3]!]: tomlValue(value) };
    }
  }
  return { servers: out, unread };
}

/**
 * Every MCP server in the agent's config file (read only), or in `file` when given (a
 * registration recorded in another file). A missing file has none.
 */
export function agentServers(agent: McpAgent, env: NodeJS.ProcessEnv, file = AGENTS[agent].file(env)): AgentServers {
  const info = AGENTS[agent];
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { agent, file, entries: [] };
    return { agent, file, entries: [], error: (err as Error).message };
  }
  const entry = (server: string, e: unknown): McpEntry => {
    const o = isObject(e) ? e : {};
    const args = stringList(o.args);
    const url = o.url ?? o.httpUrl;
    const remote = "url" in o || "httpUrl" in o || o.type === "http" || o.type === "sse";
    const gateway =
      typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/mcp\/(.+)$/.exec(url)?.[1] === encodeURIComponent(server);
    const env = isObject(o.env)
      ? Object.entries(o.env).filter((e): e is [string, string] => typeof e[1] === "string")
      : [];
    return {
      agent,
      server,
      file,
      ...(remote ? ({ transport: gateway ? "gateway" : "remote" } as const) : {}),
      ...(("args" in o && !args) || ("env" in o && !isObject(o.env)) ? ({ unread: true } as const) : {}),
      ...(typeof o.command === "string" ? { command: o.command } : {}),
      ...(args ? { args } : {}),
      ...(env.length ? { env: Object.fromEntries(env) } : {}),
      ...(o.disabled === true && info.enable ? { enableWith: info.enable(server) } : {}),
    };
  };
  if (info.format === "toml") {
    const { servers, unread } = tomlServers(text);
    return {
      agent,
      file,
      entries: [...servers].map(([server, e]) => ({
        ...entry(server, e),
        ...(unread.has(server) ? { unread: true as const } : {}),
      })),
    };
  }
  let v: unknown;
  try {
    v = parseJsonc(text);
  } catch (err) {
    return { agent, file, entries: [], error: `not valid JSON (${(err as Error).message})` };
  }
  const servers = isObject(v) && isObject(v.mcpServers) ? v.mcpServers : {};
  return { agent, file, entries: Object.entries(servers).map(([server, e]) => entry(server, e)) };
}

export const entryDetail = {
  gateway: "uses turno's gateway",
  remote: "uses a remote server",
  unreadable: "could not be read",
};

/** Compare only the environment keys setup requires. */
export function compareEntry(entry: McpEntry | undefined, command: string, args: readonly string[]) {
  if (!entry) return "missing";
  if (entry.transport) return entry.transport;
  if (entry.unread || !entry.command) return "unreadable";
  if (entry.command !== command) return "command";
  if (entry.args?.length !== args.length || entry.args.some((word, i) => word !== args[i])) return "args";
  return Object.entries(namesEnv()).some(([k, v]) => entry.env?.[k] !== v) ? "env" : "match";
}

/** The identity's server in the agent's config, if it has one. */
export function findEntry(agent: McpAgent, id: string, env: NodeJS.ProcessEnv): McpEntry | undefined {
  return agentServers(agent, env).entries.find((e) => e.server === serverName(id));
}

type InvocationEntry = Pick<McpEntry, "command" | "args" | "transport">;

/** The launcher word after which the server's arguments start. */
function turnoInvocation(e: InvocationEntry): { index: number; legacy?: true } | undefined {
  if (e.transport) return undefined;
  const words = [e.command ?? "", ...(e.args ?? [])];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--package" || word === "-p") {
      i++;
      continue;
    }
    if (word.startsWith("-")) continue;
    if (
      /(^|[\\/])turno-browser-mcp(?:\.cmd|\.exe|@[^\\/\s]+)?$/i.test(word) ||
      /turno-browser[\\/].*bin[\\/]mcp\.js$/.test(word)
    )
      return { index: i };
    if (/(^|[\\/])turno-browser(?:\.exe)?$/i.test(word) && words[i + 1] === "mcp") return { index: i + 1 };
    if (/(^|[\\/])turno(?:\.cmd|\.exe)?$/i.test(word)) return { index: i, legacy: true };
  }
  return undefined;
}

/** True when the entry runs the browser server or its turno launcher. */
export function isTurnoEntry(e: McpEntry): boolean {
  return turnoInvocation(e) !== undefined;
}

/** Server arguments after the launcher, past any package runner's own options. */
export function browserEntryArgs(e: InvocationEntry): string[] {
  const invocation = e.command ? turnoInvocation(e) : undefined;
  const rest = (e.args ?? []).slice(invocation?.index ?? 0);
  if (invocation && !invocation.legacy) return rest;
  const first = rest.findIndex((word) => word.startsWith("--"));
  return first < 0 ? [] : rest.slice(first);
}

/** The identity an entry serves: its `--identity` argument, else its `browser-<id>` name. */
export function entryIdentity(e: McpEntry): string | undefined {
  const args = e.args ?? [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--identity") return args[i + 1]?.replace(/^browser:/, "");
    if (args[i]!.startsWith("--identity=")) return args[i]!.slice("--identity=".length).replace(/^browser:/, "");
  }
  return e.server.startsWith("browser-") ? e.server.slice("browser-".length) : undefined;
}

/**
 * The turno-browser servers in every known agent's config: the entries that run
 * turno-browser-mcp (or turno). Config files that exist and cannot be read come back in `errors`.
 */
export function browserEntries(env: NodeJS.ProcessEnv): { entries: McpEntry[]; errors: AgentServers[] } {
  const entries: McpEntry[] = [];
  const errors: AgentServers[] = [];
  for (const agent of MCP_AGENTS) {
    const found = agentServers(agent, env);
    if (found.error) errors.push(found);
    entries.push(...found.entries.filter(isTurnoEntry));
  }
  return { entries, errors };
}

/** True when the entry's command can start: an absolute path that exists, or a name on the PATH. */
export function entryCommandFound(e: McpEntry, env: NodeJS.ProcessEnv): boolean {
  const command = e.command;
  if (!command) return false;
  if (command.includes("/") || command.includes("\\")) return existsSync(command);
  return Boolean(findOnPath(command, env));
}

/** One registration `init` made or found: the agent, the server name and the file it went to. */
export interface Registration {
  agent: McpAgent;
  server: string;
  file: string;
  at: string;
}

/** `<state>/browser/identities/<id>/agents.json`. */
function registrationsPath(id: string, env: NodeJS.ProcessEnv): string {
  return join(identityStateDir(id, env), "agents.json");
}

/**
 * The registrations recorded for the identity, oldest first, and the record's file. `error` says
 * why a record that is there could not be read or parsed; it then has none.
 */
export function registrationRecord(
  id: string,
  env: NodeJS.ProcessEnv,
): { file: string; registrations: Registration[]; error?: string } {
  const file = registrationsPath(id, env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { file, registrations: [] };
    return { file, registrations: [], error: (err as Error).message };
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (err) {
    return { file, registrations: [], error: `not valid JSON (${(err as Error).message})` };
  }
  if (!isObject(v) || !Array.isArray(v.registrations))
    return { file, registrations: [], error: "it has no list of registrations" };
  const registrations = v.registrations.filter(
    (r): r is Registration =>
      isObject(r) &&
      (MCP_AGENTS as readonly unknown[]).includes(r.agent) &&
      typeof r.server === "string" &&
      typeof r.file === "string" &&
      typeof r.at === "string",
  );
  return { file, registrations };
}

/** The registrations recorded for the identity, oldest first; none when the file is missing or unreadable. */
export function readRegistrations(id: string, env: NodeJS.ProcessEnv): Registration[] {
  return registrationRecord(id, env).registrations;
}

/**
 * Record that the agent has the identity's server (one record per agent and server). A record
 * that is there and cannot be read is kept as it is (it names files remove needs): this throws.
 */
export function recordRegistration(id: string, env: NodeJS.ProcessEnv, reg: Registration): void {
  const record = registrationRecord(id, env);
  if (record.error) throw new Error(`${record.file} could not be read (${record.error}); it was left as it is`);
  const kept = record.registrations.filter((r) => !(r.agent === reg.agent && r.server === reg.server));
  const file = record.file;
  mkdirSync(identityStateDir(id, env), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, registrations: [...kept, reg] }, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/** What an agent's own command printed and how it ended. */
interface ExecResult {
  code: number;
  /** Its stdout and stderr, at most the last 4000 characters. */
  output: string;
}

/** Runs an agent's command with its output captured; tests replace it. */
export type ExecCommand = (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<ExecResult>;

/** cmd.exe's own characters, escaped with `^` (the rules cross-spawn uses). */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * One argument of a line cmd.exe runs a batch file with: quoted for the program's own parser
 * (backslashes before a quote doubled), then cmd's characters escaped twice, because cmd reads the
 * line once and the batch file's `%*` a second time (npm's shims pass their arguments on that way).
 */
export function cmdArgument(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

/** How Node starts a program: the file, its arguments, and whether they go to it as written. */
export interface SpawnPlan {
  file: string;
  args: string[];
  /** Node's `windowsVerbatimArguments`: the line is already quoted for cmd.exe. */
  verbatim: boolean;
}

/**
 * How to start `command` by name. On Windows an agent installed with npm is a `.cmd` shim
 * (`claude.cmd`), which Node cannot start without a shell, and with `shell: true` it would pass
 * the arguments unquoted: the shim found through PATH and PATHEXT runs through cmd.exe with each
 * argument quoted and escaped. An `.exe` (or a name not found) starts as it is.
 */
export function spawnPlan(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): SpawnPlan {
  if (platform !== "win32") return { file: command, args: [...args], verbatim: false };
  const found = findOnPath(command, env, "win32");
  if (!found || !/\.(cmd|bat)$/i.test(found)) return { file: found ?? command, args: [...args], verbatim: false };
  const line = [found.replace(CMD_META, "^$1"), ...args.map(cmdArgument)].join(" ");
  const comspec = envValue(env, "ComSpec", "win32") || "cmd.exe";
  return { file: comspec, args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

/** The default: spawn it, without a shell, for at most a minute. A missing program is code 127. */
export const execCommand: ExecCommand = (command, args, env) =>
  new Promise((resolve) => {
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    };
    let child: ReturnType<typeof spawn>;
    try {
      const plan = spawnPlan(command, args, env);
      child = spawn(plan.file, plan.args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        windowsVerbatimArguments: plan.verbatim,
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: 127, output: (err as Error).message });
      return;
    }
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (err: NodeJS.ErrnoException) =>
      resolve({ code: err.code === "ENOENT" ? 127 : 1, output: err.message }),
    );
    child.on("close", (code) => resolve({ code: code ?? 1, output: output.trim() }));
  });
