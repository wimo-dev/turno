import { execFile } from "node:child_process";
import { accessSync, constants, copyFileSync, existsSync, readFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { promisify } from "node:util";
import { type Journal, stamp } from "../core/journal.js";
import { ensurePrivateDir, paths, tildify } from "../core/paths.js";
import { realOr } from "../core/fsutil.js";

const exec = promisify(execFile);

/**
 * How turno keeps a command alive across logins: a LaunchAgent on macOS, a `systemd --user`
 * unit on Linux, nothing elsewhere. Every backend writes one file (journaled, so `turno undo`
 * restores it) and drives the service manager through its command-line tool. The commands it
 * keeps are mcpd (`mcp daemon run`) and the rotate watcher (`rotate watch`); a ServiceDef says
 * what differs between them.
 */

/** A failure the user can act on: printed as one line, never with a stack. */
export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceError";
  }
}

/** One service turno installs: its names, its command and how the service manager treats it. */
export interface ServiceDef {
  /** For messages: "mcpd", "rotate". */
  readonly name: string;
  /** The launchd label, and the plist's file name. */
  readonly label: string;
  /** The systemd unit's file name. */
  readonly unit: string;
  /** What `systemctl status` shows. */
  readonly description: string;
  /** The arguments that follow the program. */
  readonly args: readonly string[];
  /** The command a person runs under their own supervisor where there is no service manager. */
  readonly foreground: string;
  /** Set in the service environment to the backend's kind, so the command knows a supervisor restarts it. */
  readonly marker: string;
  /** Variables copied from the installing shell, besides the ones every service gets. */
  readonly passEnv?: readonly string[];
  /** `failure` restarts only after a failed exit (a clean one means the job is done); `always` after any exit. */
  readonly restart: "failure" | "always";
  /** Seconds the manager waits after the stop signal before it kills the process; the manager's own default when unset. */
  readonly stopTimeout?: number;
  /**
   * `process`: a stop ends only the service's own process, and what it started (a tmux server and the
   * sessions in it) runs on: systemd KillMode=process, launchd AbandonProcessGroup. Unset: the manager's default.
   */
  readonly killMode?: "process";
  /** launchd's ProcessType; left to the system when unset. */
  readonly processType?: "Interactive";
  /** Where launchd writes the service's output. */
  logs(env: NodeJS.ProcessEnv): { stdout: string; stderr: string };
}

/** The mcpd gateway. */
export const MCPD_SERVICE: ServiceDef = {
  name: "mcpd",
  label: "dev.turno.mcpd",
  unit: "turno-mcpd.service",
  description: "turno MCP gateway (mcpd)",
  args: ["mcp", "daemon", "run"],
  foreground: "turno mcp daemon run",
  marker: "TURNO_MCPD_SERVICE",
  restart: "failure",
  processType: "Interactive",
  logs: (env) => {
    const dir = paths(env).logsDir;
    return { stdout: join(dir, "mcpd.stdout.log"), stderr: join(dir, "mcpd.stderr.log") };
  },
};

export interface ServiceSpec {
  /** Program and its first arguments; the service's own arguments are appended. */
  program: string[];
  env: NodeJS.ProcessEnv;
}

export interface ServiceBackend {
  readonly kind: "launchd" | "systemd";
  /** "LaunchAgent" or "systemd user unit", for messages. */
  readonly noun: string;
  readonly def: ServiceDef;
  /** The file the backend writes. */
  file(env: NodeJS.ProcessEnv): string;
  render(spec: ServiceSpec): string;
  /** The program arguments recorded in an installed file. */
  programOf(text: string): string[];
  /** The environment recorded in an installed file. */
  envOf(text: string): Record<string, string>;
  /** Load (or reload) the written file and start the service. */
  load(env: NodeJS.ProcessEnv): Promise<void>;
  /** Stop the service and keep it from starting at the next login. */
  unload(env: NodeJS.ProcessEnv): Promise<void>;
  restart(env: NodeJS.ProcessEnv): Promise<void>;
  isLoaded(env: NodeJS.ProcessEnv): Promise<boolean>;
  /** Whether the service manager runs it now (loaded and not stopped or failed). */
  isRunning(env: NodeJS.ProcessEnv): Promise<boolean>;
  /** systemd only: the unit is still stopping (deactivating). */
  isStopping?(env: NodeJS.ProcessEnv): Promise<boolean>;
  /** The commands `load` runs, as a person would type them, for `--dry-run`. */
  loadCommands(env: NodeJS.ProcessEnv): string[];
  /** The commands `unload` runs, same form. */
  unloadCommands(env: NodeJS.ProcessEnv): string[];
}

/** The command line of the service: program, then the service's arguments. */
export function serviceArgs(spec: ServiceSpec, def: ServiceDef = MCPD_SERVICE): string[] {
  return [...spec.program, ...def.args];
}

/** Variables the service needs: PATH (service managers start with a minimal one), HOME and turno's own overrides. */
export function serviceEnv(
  spec: ServiceSpec,
  kind: ServiceBackend["kind"],
  def: ServiceDef = MCPD_SERVICE,
): Record<string, string> {
  const vars: Record<string, string> = {
    PATH: spec.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: paths(spec.env).home,
  };
  for (const k of [
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_DATA_HOME",
    "LANG",
    "TURNO_CONFIG_DIR",
    "TURNO_STATE_DIR",
    "TURNO_DATA_DIR",
    // Where keychain: references resolve: without it the service would read the system's store
    // while the shell writes to a secret helper.
    "TURNO_SECRET_STORE",
    ...(def.passEnv ?? []),
  ]) {
    if (spec.env[k]) vars[k] = spec.env[k] as string;
  }
  vars[def.marker] = kind;
  return vars;
}

/** A command word as a shell would need it written: quoted when it holds anything but plain characters. */
export function shellWord(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Run a service manager command. A missing tool becomes a one-line ServiceError instead of
 * `spawn launchctl ENOENT` with a stack. `name` is the service the message is about.
 */
export async function runTool(
  tool: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout = 10_000,
  name = MCPD_SERVICE.name,
): Promise<string> {
  try {
    const { stdout } = await exec(tool, args, { timeout, env });
    return stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === "ENOENT")
      throw new ServiceError(`${tool} was not found on PATH; it is needed to manage the ${name} service`);
    const detail = (e as { killed?: boolean }).killed
      ? `did not finish within ${timeout / 1000} s`
      : (e.stderr ?? "").trim().split("\n")[0] || e.message.split("\n")[0];
    throw new ServiceError(`${tool} ${args.join(" ")} failed: ${detail}`);
  }
}

/**
 * Paths that change when a version manager or Homebrew switches versions. A service that
 * runs them breaks after `nvm uninstall`, `brew cleanup` and the like.
 */
const UNSTABLE = [
  /\/\.nvm\/versions\//,
  /\/Cellar\//,
  /\/\.volta\/tools\/image\//,
  /\/fnm\/node-versions\//,
  /\/\.asdf\/installs\//,
  /\/mise\/installs\//,
  /\/_npx\//,
  /\/\.npm\/_npx\//,
  /\/n\/versions\//,
  /\/\.local\/share\/pnpm\/\.tools\//,
  /\/\.local\/share\/pnpm\/dlx-/,
];

export function isUnstablePath(p: string): boolean {
  return UNSTABLE.some((re) => re.test(p));
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function whichAll(cmd: string, env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((d) => join(d, cmd))
    .filter(executable);
}

export interface ProgramChoice {
  program: string[];
  /** Why the choice may break later, when it may. */
  warning?: string;
}

/**
 * What the service should run. In order: a `turno` on PATH at a stable location that is this
 * same installation (or a Volta shim); the running node and script when both are stable; a
 * stable node found on PATH or in the usual places with this script when the script is
 * stable; otherwise the running node and script, with a warning.
 */
export function chooseProgram(opts: { env: NodeJS.ProcessEnv; execPath: string; script: string }): ProgramChoice {
  const script = realOr(opts.script);
  for (const t of whichAll("turno", opts.env)) {
    if (isUnstablePath(t)) continue;
    const r = realOr(t);
    if (r === script || basename(r) === "volta-shim") return { program: [t] };
  }
  if (!isUnstablePath(script)) {
    if (!isUnstablePath(opts.execPath)) return { program: [opts.execPath, script] };
    const node = [...whichAll("node", opts.env), "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find(
      (n) => !isUnstablePath(n) && executable(n),
    );
    if (node) return { program: [node, script] };
  }
  return {
    program: [opts.execPath, script],
    warning: `the service runs node from ${tildify(opts.execPath, opts.env)}; after switching Node versions run \`turno upgrade --finish\``,
  };
}

/** Whether `systemd --user` can be used here. */
async function systemdAvailable(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await exec("systemctl", ["--user", "show-environment"], { timeout: 5000, env });
    return true;
  } catch {
    return false;
  }
}

/**
 * The backend for this platform. Throws a one-line ServiceError where there is none (Linux
 * without systemd, other systems): the service's command still works under any supervisor.
 */
export async function serviceBackend(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  def: ServiceDef = MCPD_SERVICE,
): Promise<ServiceBackend> {
  if (platform === "darwin") return (await import("./launchd.js")).launchdFor(def);
  if (platform === "linux") {
    if (!(await systemdAvailable(env))) {
      throw new ServiceError(
        `no systemd user instance here (systemctl --user does not answer); run \`${def.foreground}\` under your own supervisor instead`,
      );
    }
    return (await import("./systemd.js")).systemdFor(def);
  }
  throw new ServiceError(
    `keeping ${def.name} alive is not supported on ${platform}; run \`${def.foreground}\` under your own supervisor instead`,
  );
}

/** The backend whose file is installed, without asking the service manager. */
export async function installedBackend(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  def: ServiceDef = MCPD_SERVICE,
): Promise<ServiceBackend | undefined> {
  const b =
    platform === "darwin"
      ? (await import("./launchd.js")).launchdFor(def)
      : platform === "linux"
        ? (await import("./systemd.js")).systemdFor(def)
        : undefined;
  return b && existsSync(b.file(env)) ? b : undefined;
}

/**
 * Where the copy of a file goes before it is overwritten: `<dir>/<file name>.bak-<YYYYMMDDHHMMSS>`, local
 * time, numbered when taken. Never beside the file: a manager that scans its folder could load a copy.
 */
function backupPath(dir: string, file: string, now: Date = new Date()): string {
  const base = join(dir, `${basename(file)}.bak-${stamp(now).replace("-", "")}`);
  let path = base;
  for (let n = 2; existsSync(path); n++) path = `${base}-${n}`;
  return path;
}

interface InstallResult {
  file: string;
  text: string;
  changed: boolean;
  /** The copy of the file this one replaced (on a dry run, where it would go). */
  backup?: string;
}

/**
 * Write the service file through the journal and (unless dry) load it. With `backupDir`, a file it
 * replaces is first copied there (`backupPath`), so a hand-edited one is never lost; a copy that cannot
 * be made stops the install before anything is written.
 */
export async function installService(
  backend: ServiceBackend,
  spec: ServiceSpec,
  journal: Journal,
  opts: { backupDir?: string } = {},
): Promise<InstallResult> {
  const file = backend.file(spec.env);
  const text = backend.render(spec);
  let before: string | undefined;
  try {
    before = readFileSync(file, "utf8");
  } catch {
    before = undefined;
  }
  const changed = before !== text;
  const backup = opts.backupDir && before !== undefined && changed ? backupPath(opts.backupDir, file) : undefined;
  if (journal.dryRun) return { file, text, changed, ...(backup ? { backup } : {}) };
  if (backup) {
    try {
      ensurePrivateDir(opts.backupDir!, spec.env);
      copyFileSync(file, backup);
    } catch (err) {
      const why = (err as Error).message.split("\n")[0];
      throw new ServiceError(
        `could not copy ${tildify(file, spec.env)} to ${tildify(backup, spec.env)} before replacing it: ${why}`,
      );
    }
  }
  if (changed) journal.write(file, text, 0o644);
  await backend.load(spec.env);
  return { file, text, changed, ...(backup ? { backup } : {}) };
}

/** Stop the service and remove its file through the journal (so it does not come back at login). */
export async function removeService(
  backend: ServiceBackend,
  env: NodeJS.ProcessEnv,
  journal: Journal,
): Promise<{ file: string; existed: boolean }> {
  const file = backend.file(env);
  const existed = existsSync(file);
  if (journal.dryRun) return { file, existed };
  if (await backend.isLoaded(env)) await backend.unload(env);
  if (existed) journal.remove(file);
  return { file, existed };
}
