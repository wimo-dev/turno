import { spawn } from "node:child_process";
import { editConfig, readConfigText } from "../../core/config-edit.js";
import {
  type Config,
  type HostConfig,
  isValidHostName,
  isValidProfileName,
  loadConfig,
  parseConfig,
} from "../../core/config.js";
import { Journal } from "../../core/journal.js";
import { paths, tildify } from "../../core/paths.js";
import { listProfiles } from "../../core/profiles.js";
import {
  type Host,
  type HostProbe,
  type Reach,
  forgetHost,
  orcaCommand,
  probeHost,
  resolveHost,
  versionOf,
} from "../../core/remote.js";
import { authNotice, scrubRemote } from "../../core/scrub.js";
import { ensureTable, hasTable, removeTable, setValue } from "../../core/toml-edit.js";
import { packageInfo } from "../../core/version.js";
import { type FlagSpec, JSON_FLAG, bool, flagsOf, parseFlags, str } from "../args.js";
import { Exit } from "../exit.js";
import { group } from "../group.js";
import { nextStep } from "../hints.js";
import { CliError, type Io, fail } from "../io.js";
import { emit, jsonOutput } from "../output.js";
import { style } from "../style.js";

/** One line of `turno host list`: this machine first, then each `[hosts.<name>]`. */
export interface HostRow {
  host: string;
  /** How the host answered; "local" for this machine, which never runs ssh. */
  reach: Reach | "local";
  turno?: string;
  browser?: string;
  orca?: string;
  /** Profile names only: never an email or a sign-in link. */
  profiles?: string[];
  owner: "me" | "other";
}

/** `turno host list --json`: one element per host. */
const LIST_JSON = jsonOutput(["host", "reach", "turno", "browser", "orca", "profiles", "owner"]);

const OFFLINE_HINT = "or add --offline to write the entry without asking the host";
const LOCAL_TIMEOUT_MS = 10_000;
const MAX_LOCAL_OUTPUT = 1024 * 1024;
/** How long a local program that exited may still take to hand over what it printed. */
const EXIT_GRACE_MS = 200;

interface LocalRun {
  /** Set when the program could not start. */
  error?: NodeJS.ErrnoException;
  /** Its exit status; null when it was stopped at the time limit or by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a program of this machine with no stdin and a time limit. It answers at the limit, or soon
 * after the program exits, even when a child the program left still holds its output open.
 */
function runLocal(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = LOCAL_TIMEOUT_MS,
): Promise<LocalRun> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const settle = (run: Pick<LocalRun, "error" | "code">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ...run, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle({ code: null });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_LOCAL_OUTPUT) stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_LOCAL_OUTPUT) stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => settle({ error, code: null }));
    child.on("exit", (code) => {
      grace = setTimeout(() => settle({ code }), EXIT_GRACE_MS);
    });
    child.on("close", (code) => settle({ code }));
  });
}

/** The version a program of this machine prints for `--version`, when it is there and answers. */
async function localVersion(cmd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const run = await runLocal(cmd, ["--version"], env, 5000);
  return run.error || run.code !== 0 ? undefined : versionOf(run.stdout);
}

/** The first non-empty line of `text`, scrubbed and cut: enough to say what a program complained about. */
function firstLine(text: string): string | undefined {
  return scrubRemote(text)
    .text.split("\n")
    .find((l) => l.trim())
    ?.trim()
    .slice(0, 200);
}

/** The environments in `orca environment list --json`: the list is read from wherever the answer keeps it. */
function orcaEnvironments(stdout: string): { shown: string; names: string[] }[] | undefined {
  const find = (v: unknown, depth = 0): unknown[] | undefined => {
    if (Array.isArray(v)) return v;
    if (typeof v !== "object" || v === null || depth > 3) return undefined;
    for (const key of ["environments", "result", "items", "data"]) {
      const found = find((v as Record<string, unknown>)[key], depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  let list: unknown[] | undefined;
  try {
    list = find(JSON.parse(stdout));
  } catch {
    return undefined;
  }
  return list?.flatMap((e) => {
    const o = typeof e === "object" && e !== null ? (e as Record<string, unknown>) : { name: e };
    const names = [o.name, o.id].filter((n): n is string => typeof n === "string" && n !== "");
    return names.length ? [{ shown: names[0]!, names }] : [];
  });
}

/** The environment `name` must exist in this machine's Orca: a CliError that says what is wrong when it does not. */
async function checkOrcaEnvironment(name: string, env: NodeJS.ProcessEnv): Promise<void> {
  const cmd = orcaCommand(env);
  const run = await runLocal(cmd, ["environment", "list", "--json"], env);
  if (run.error?.code === "ENOENT")
    throw new CliError(
      `Orca was not found (${cmd}); install Orca or set ORCA_CLI_COMMAND to its executable, ${OFFLINE_HINT}`,
    );
  if (run.error) throw new CliError(`${cmd} cannot run: ${run.error.message}`);
  if (run.code !== 0) {
    const why = firstLine(run.stderr);
    throw new CliError(
      `${cmd} environment list ${run.code === null ? "did not answer in time" : `failed (exit ${run.code})`}${why ? `: ${why}` : ""}`,
    );
  }
  const environments = orcaEnvironments(run.stdout);
  if (!environments) throw new CliError(`could not read the list of environments from ${cmd} environment list --json`);
  if (environments.some((e) => e.names.includes(name))) return;
  throw new CliError(
    `Orca has no environment named "${name}"; it has ${environments.length ? environments.map((e) => e.shown).join(", ") : "none"}`,
  );
}

/** `probeHost` that never rejects: a probe that breaks is a host that did not answer, with what broke. */
async function safeProbe(host: Host, env: NodeJS.ProcessEnv, o: { profiles?: boolean } = {}): Promise<HostProbe> {
  try {
    return await probeHost(host, env, o);
  } catch (e) {
    const detail = firstLine(e instanceof Error ? e.message : String(e));
    return { reach: "down", ...(detail ? { detail } : {}) };
  }
}

/** This machine's row: turno here, the tools it can see, its profiles. No ssh. */
async function localRow(config: Config, env: NodeJS.ProcessEnv): Promise<HostRow> {
  const [browser, orca] = await Promise.all([localVersion("turno-browser", env), localVersion(orcaCommand(env), env)]);
  return {
    host: "local",
    reach: "local",
    turno: packageInfo().version,
    ...(browser ? { browser } : {}),
    ...(orca ? { orca } : {}),
    profiles: listProfiles(config, env),
    owner: "me",
  };
}

function remoteRow(host: Host, probe: HostProbe): HostRow {
  return {
    host: host.name,
    reach: probe.reach,
    ...(probe.turnoVersion ? { turno: probe.turnoVersion } : {}),
    ...(probe.browserVersion ? { browser: probe.browserVersion } : {}),
    ...(probe.orcaVersion ? { orca: probe.orcaVersion } : {}),
    // Names turno itself would accept: what a host sends is shown only in that shape.
    ...(probe.profiles ? { profiles: probe.profiles.filter(isValidProfileName) } : {}),
    owner: host.owner,
  };
}

/**
 * Every host as it answers now, `local` first. Hosts are asked at the same time, each with its own
 * time limit, so a slow one never holds up the others, and one whose probe breaks shows as down.
 * All calls are done when this returns.
 */
export async function hostList(config: Config, env: NodeJS.ProcessEnv): Promise<HostRow[]> {
  const remote = Object.keys(config.hosts).map(async (name) => {
    const host = resolveHost(name, config);
    return remoteRow(host, await safeProbe(host, env, { profiles: true }));
  });
  const [local, others] = await Promise.all([localRow(config, env), Promise.all(remote)]);
  return [local, ...others];
}

/** `turno host list` as lines: a header, then one row per host; what is unknown shows as `?`, what is absent as `-`. */
function renderHosts(rows: HostRow[], io: Io): string[] {
  const s = style(io);
  const known = (r: HostRow) => r.reach === "local" || r.reach === "yes" || r.reach === "no-turno";
  const cell = (value: string | undefined, r: HostRow) => value ?? s.muted(known(r) ? "-" : "?");
  const head = ["host", "reach", "turno", "turno-browser", "orca", "profiles"].map((h) => s.muted(h));
  const body = rows.map((r) => [
    r.owner === "other" ? `${r.host}${s.muted(" (other)")}` : r.host,
    r.reach === "local" || r.reach === "yes" ? s.ok(r.reach) : s.warn(r.reach),
    cell(r.turno, r),
    cell(r.browser, r),
    cell(r.orca, r),
    cell(r.profiles?.length ? r.profiles.join(", ") : undefined, r),
  ]);
  return s.table([head, ...body], { indent: 0, columns: [{}, {}, {}, { drop: 2 }, { drop: 1 }, {}] });
}

async function list(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, JSON_FLAG, 0);
  const config = loadConfig(io.env);
  const rows = await hostList(config, io.env);
  if (bool(p, "json")) {
    emit(io, p, LIST_JSON, rows);
    return 0;
  }
  for (const line of renderHosts(rows, io)) io.out(line);
  if (rows.length === 1) io.out("No hosts yet. Add one with: turno host add <name>");
  return 0;
}

const ADD_SPEC: FlagSpec = {
  ssh: { type: "string" },
  orca: { type: "string" },
  owner: { type: "string" },
  offline: { type: "boolean" },
};

const ADD_USAGE = "usage: turno host add <name> [--ssh <alias>] [--orca <env>] [--owner other] [--offline]";

/** What `value` of `--<flag>` may not be: empty, a word with spaces or controls, or an ssh option in disguise. */
function checkWord(flag: string, value: string): void {
  if (!value.trim() || /[\s\p{Cc}]/u.test(value)) fail(`--${flag} needs one word with no spaces`);
  if (value.startsWith("-")) fail(`--${flag} must not start with "-"`);
}

/** The host `name` in a form `host add` and `host remove` cannot edit, or one already there: a CliError either way. */
function refuseExisting(name: string, config: Config, io: Io): void {
  if (!Object.hasOwn(config.hosts, name)) return;
  const file = tildify(paths(io.env).configFile, io.env);
  if (!hasTable(readConfigText(io.env), `hosts.${name}`))
    throw new CliError(
      `host ${name} is defined in a form turno cannot edit (a quoted name, dotted keys or an inline table); change it by hand in ${file} (turno config edit)`,
    );
  throw new CliError(`host ${name} is already in ${file}; remove it first with: turno host remove ${name}`);
}

/** What a host that answered tells `host add`, in one line. */
function answered(name: string, probe: HostProbe, home: string | undefined): string {
  if (probe.reach === "no-turno") return `${name} answers, and turno is not installed there`;
  const found = [
    probe.turnoVersion ? `turno ${probe.turnoVersion}` : "turno",
    probe.browserVersion ? `turno-browser ${probe.browserVersion}` : undefined,
    probe.orcaVersion ? `Orca ${probe.orcaVersion}` : undefined,
    home ? `home ${home}` : undefined,
  ].filter(Boolean);
  return `${name} answers: ${found.join(", ")}`;
}

/** The error for a probe that did not reach the host (exit 7 for an authorization step, 6 otherwise). */
function unreachable(name: string, ssh: string, probe: HostProbe): CliError {
  if (probe.reach === "auth")
    return new CliError(
      `${authNotice(name)}. Nothing was written; authorize it and run the command again, ${OFFLINE_HINT}`,
      Exit.hostAuth,
    );
  const how = `nothing was written; run ssh ${ssh} by hand to look at it, ${OFFLINE_HINT}`;
  if (probe.reach === "key")
    return new CliError(`the host key of ${name} (${ssh}) is unknown or has changed; ${how}`, Exit.hostUnreachable);
  return new CliError(
    `${name} did not answer${probe.detail ? ` (${probe.detail})` : ""}; ${how}`,
    Exit.hostUnreachable,
  );
}

async function add(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, ADD_SPEC, 1);
  const name = p.positionals[0];
  if (!name) return fail(ADD_USAGE);
  if (name === "local") fail("local is this machine and always there; pick another name");
  if (!isValidHostName(name))
    fail(`invalid host name "${name}": use lowercase letters, digits, - and _, starting with a letter or digit`);
  const ssh = str(p, "ssh") ?? name;
  checkWord("ssh", ssh);
  const orca = str(p, "orca");
  if (orca !== undefined) checkWord("orca", orca);
  const owner = str(p, "owner") ?? "me";
  if (owner !== "me" && owner !== "other") fail('--owner is "me" or "other"');
  const offline = bool(p, "offline");

  refuseExisting(name, loadConfig(io.env), io);
  // Before asking the host: a wrong environment should not leave anything behind.
  if (orca !== undefined && !offline) await checkOrcaEnvironment(orca, io.env);
  let probe: HostProbe | undefined;
  if (!offline) {
    probe = await probeHost({ name, ssh, owner }, io.env);
    if (probe.reach !== "yes" && probe.reach !== "no-turno") throw unreachable(name, ssh, probe);
  }

  // An absolute path only: the host's home is written as it is read, and a map of paths relies on it.
  const home = probe?.home && /^\/[^\r\n]*$/.test(probe.home) ? probe.home : undefined;
  const entry: HostConfig = { ssh, ...(orca !== undefined ? { orca } : {}), ...(home ? { home } : {}), owner };
  const journal = new Journal(io.env, `host add ${name}`);
  const table = `hosts.${name}`;
  editConfig(io.env, journal, (t) => {
    let text = ensureTable(t, table);
    for (const [key, value] of Object.entries(entry)) text = setValue(text, table, key, value);
    return text;
  });
  io.out(`+ [${table}] in ${tildify(paths(io.env).configFile, io.env)}`);
  io.out(probe ? answered(name, probe, home) : `${name} was not asked (--offline)`);
  const hint = journal.hint();
  if (hint) io.out(hint);
  nextStep(
    io,
    probe?.reach === "no-turno"
      ? `install turno on ${name} (npm install --global turno-cli); turno host list shows how every host answers`
      : "turno host list shows how every host answers",
  );
  return 0;
}

async function remove(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, {}, 1);
  const name = p.positionals[0];
  if (!name) return fail("usage: turno host remove <name>");
  const config = loadConfig(io.env);
  resolveHost(name, config);
  const file = paths(io.env).configFile;
  const table = `hosts.${name}`;
  if (!hasTable(readConfigText(io.env), table))
    throw new CliError(
      `host ${name} is defined in a form turno cannot edit (a quoted name, dotted keys or an inline table); remove it by hand in ${tildify(file, io.env)} (turno config edit)`,
    );
  const journal = new Journal(io.env, `host remove ${name}`);
  editConfig(io.env, journal, (t) => {
    const after = removeTable(t, table);
    // A sub-table such as [hosts.<name>.x] would keep the host alive: say so instead of half removing it.
    if (Object.hasOwn(parseConfig(after, file, io.env).hosts, name))
      throw new CliError(
        `host ${name} is also defined somewhere else in ${tildify(file, io.env)}; nothing was removed`,
      );
    return after;
  });
  forgetHost(name, io.env);
  io.out(`- [${table}] from ${tildify(file, io.env)}`);
  io.out(`Nothing on ${name} changed.`);
  const hint = journal.hint();
  if (hint) io.out(hint);
  return 0;
}

export const command = group(
  "host",
  "other machines turno reaches over SSH or Orca: add, list, remove, doctor",
  {
    add: {
      summary:
        "ask a machine over SSH and declare it in config.toml with its home folder (--offline skips the question); turno undo reverts it",
      synopsis: "<name> [--ssh <alias>] [--orca <env>] [--owner other] [--offline]",
      args: ["any"],
      flags: flagsOf(ADD_SPEC),
      details: [
        "--ssh is the alias ssh resolves from ~/.ssh/config (default: the host's name).",
        "--orca is the machine's environment in Orca, checked in this machine's Orca.",
        "--owner other marks a machine that belongs to someone else.",
        "--offline writes the entry without asking the host or Orca.",
      ].join("\n"),
      run: add,
    },
    list: {
      summary: "this machine and each host: how it answers, its turno, turno-browser and Orca versions, its profiles",
      synopsis: "[--json]",
      flags: flagsOf(JSON_FLAG),
      details: [
        "reach is yes, auth (the host asks to authorize the connection in a browser),",
        "key (host key unknown or changed), down, or no-turno. Profiles show as names",
        "only, never as accounts.",
      ].join("\n"),
      json: LIST_JSON,
      run: list,
    },
    remove: {
      summary: "drop a host from config.toml (nothing on the host changes); turno undo reverts it",
      synopsis: "<name>",
      args: ["host"],
      run: remove,
    },
  },
  {
    fallback: "list",
    examples: [
      "turno host add devbox",
      "turno host add laptop --orca laptop",
      "turno host list --json=host,reach",
      "turno host remove devbox",
    ],
  },
);
