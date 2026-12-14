import { basename, join } from "node:path";
import { type Config, type RotateConfig, loadConfig } from "../../core/config.js";
import { Journal } from "../../core/journal.js";
import { tildify } from "../../core/paths.js";
import { listProfiles } from "../../core/profiles.js";
import { rotateDir } from "../../core/rotate/state.js";
import { orcaExecutable, tmuxExecutable } from "../../core/rotate/terminal.js";
import {
  type ServiceBackend,
  type ServiceDef,
  ServiceError,
  chooseProgram,
  installService,
  installedBackend,
  removeService,
  serviceBackend,
} from "../../mcpd/service.js";
import { DRY_RUN, bool, parseFlags } from "../args.js";
import type { Io } from "../io.js";
import { findOnPath } from "../launch.js";
import { style } from "../style.js";
import type { Check } from "./doctor.js";
import { entryScript } from "./mcpd.js";
import { loginState } from "./usage.js";

/**
 * `turno rotate install` and `uninstall`: the watcher (`turno rotate watch`) as a user service, a
 * LaunchAgent on macOS or a systemd user unit on Linux, and the rotate part of `turno doctor`. The
 * service code is the mcpd one (`mcpd/service.ts`); this file says what differs for the watcher.
 */

/**
 * The rotate watcher. It restarts after any exit, and its stop timeout is generous: on a stop signal the
 * watcher finishes the relaunch step it is in (between `/exit` and the new session) before it exits, and a
 * short default would kill it there. The terminal programs it types through are passed on from the
 * installing shell, with PATH.
 */
export const ROTATE_SERVICE: ServiceDef = {
  name: "rotate",
  label: "dev.turno.rotate",
  unit: "turno-rotate.service",
  description: "turno rotate watcher (moves sessions to another account before their limit)",
  args: ["rotate", "watch"],
  foreground: "turno rotate watch",
  marker: "TURNO_ROTATE_SERVICE",
  passEnv: ["TURNO_ORCA", "TURNO_TMUX", "ORCA_CLI_COMMAND"],
  restart: "always",
  stopTimeout: 120,
  logs: (env) => {
    const log = join(rotateDir(env), "watch.log");
    return { stdout: log, stderr: log };
  },
};

/** Why rotate is off, or undefined when it is on. */
function offReason(config: Config): string | undefined {
  if (!config.rotate) return "config.toml has no [rotate] table";
  return config.rotate.enabled ? undefined : "[rotate] says enabled = false";
}

/** Run a service step; a ServiceError is one line on stderr and exit 1, never a stack. */
async function serviceStep(io: Io, step: () => Promise<number>): Promise<number> {
  try {
    return await step();
  } catch (err) {
    if (err instanceof ServiceError) {
      io.err(`turno: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

interface ServiceOptions {
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}

/** Write the service file (keeping a copy of one it replaces) and load it; `--dry-run` prints both and does neither. */
export async function installRotate(io: Io, opts: ServiceOptions = {}): Promise<number> {
  const { dryRun = false, platform = process.platform } = opts;
  const off = offReason(loadConfig(io.env));
  return serviceStep(io, async () => {
    const backend = await serviceBackend(io.env, platform, ROTATE_SERVICE);
    const choice = chooseProgram({ env: io.env, execPath: process.execPath, script: entryScript() });
    const journal = new Journal(io.env, "rotate install", dryRun);
    const r = await installService(backend, { program: choice.program, env: io.env }, journal, { backup: true });
    const t = (file: string) => tildify(file, io.env);
    if (dryRun) {
      io.out(`would write ${t(r.file)}${r.changed ? "" : " (unchanged)"} and load the ${backend.noun}`);
      if (r.backup) io.out(`would back up the existing file to ${t(r.backup)}`);
      io.out("");
      io.out(r.text.trimEnd());
      io.out("");
      io.out("would run:");
      for (const command of backend.loadCommands(io.env)) io.out(`  ${command}`);
    } else {
      io.out(style(io).note("ok", `${backend.noun} ${r.changed ? "written" : "unchanged"}: ${t(r.file)}`));
      if (r.backup) io.out(`kept a copy of the file it replaced: ${t(r.backup)}`);
      io.out("the watcher runs now and at every login: turno rotate status shows it, turno doctor checks the service");
    }
    if (off) io.err(style(io).note("warn", `rotate is off (${off}): the watcher idles until the [rotate] table is on`));
    if (choice.warning) io.err(style(io).note("warn", `warning: ${choice.warning}`));
    const hint = journal.hint();
    if (hint) io.out(hint);
    return 0;
  });
}

/** Stop the service and remove its file, so the watcher does not come back at login. */
export async function uninstallRotate(io: Io, opts: ServiceOptions = {}): Promise<number> {
  const { dryRun = false, platform = process.platform } = opts;
  return serviceStep(io, async () => {
    let backend: ServiceBackend | undefined = await installedBackend(io.env, platform, ROTATE_SERVICE);
    if (!backend) {
      try {
        backend = await serviceBackend(io.env, platform, ROTATE_SERVICE);
      } catch (err) {
        // No service manager here: there is nothing installed to remove.
        if (!(err instanceof ServiceError)) throw err;
      }
    }
    if (!backend) {
      io.out("the rotate service is not installed");
      return 0;
    }
    const journal = new Journal(io.env, "rotate uninstall", dryRun);
    const r = await removeService(backend, io.env, journal);
    const file = tildify(r.file, io.env);
    if (!r.existed) io.out(`the rotate service is not installed (no ${file})`);
    else if (dryRun) {
      io.out(`would remove ${file}, and run when the service is loaded:`);
      for (const command of backend.unloadCommands(io.env)) io.out(`  ${command}`);
    } else io.out(`removed ${file} (turno rotate install puts it back)`);
    const hint = journal.hint();
    if (hint) io.out(hint);
    return 0;
  });
}

/** `turno rotate install [--dry-run]`. */
export async function install(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, DRY_RUN, 0);
  return installRotate(io, { dryRun: bool(p, "dry-run") });
}

/** `turno rotate uninstall [--dry-run]`. */
export async function uninstall(args: string[], io: Io): Promise<number> {
  const p = parseFlags(args, DRY_RUN, 0);
  return uninstallRotate(io, { dryRun: bool(p, "dry-run") });
}

interface RotateCheckOptions {
  platform?: NodeJS.Platform;
  /** Whether a profile is logged in; undefined when that cannot be told. */
  loggedIn?: (profile: string, env: NodeJS.ProcessEnv) => Promise<boolean | undefined>;
}

/** Whether the service is installed and running, asked of the service manager only when its file is there. */
async function serviceCheck(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<Check> {
  const backend = await installedBackend(env, platform, ROTATE_SERVICE);
  if (!backend) {
    if (platform !== "darwin" && platform !== "linux")
      return {
        area: "rotate",
        level: "info",
        text: `rotate: no service manager support on ${platform}; run turno rotate watch under your own supervisor`,
      };
    return {
      area: "rotate",
      level: "warn",
      text: "rotate: the watcher is not installed as a service, so nothing moves sessions at a limit",
      hint: "turno rotate install",
    };
  }
  const file = tildify(backend.file(env), env);
  if (await backend.isRunning(env)) return { area: "rotate", level: "ok", text: `rotate: watcher running (${file})` };
  return {
    area: "rotate",
    level: "warn",
    text: `rotate: the ${backend.noun} ${file} is installed but not running`,
    hint: "turno rotate install",
  };
}

/**
 * The terminal programs rotate can type through, found by the setting and what is on PATH. Nothing is
 * run: `orca` on Linux is often the screen reader, and the question is only whether the program is there.
 */
function driverCheck(rc: RotateConfig, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Check {
  const wanted = [
    ...(rc.terminal === "tmux" ? [] : [orcaExecutable(env, platform)]),
    ...(rc.terminal === "orca" ? [] : [tmuxExecutable(env)]),
  ];
  const found = wanted.flatMap((name) => {
    const at = findOnPath(name, env);
    return at ? [`${basename(name)} at ${tildify(at, env)}`] : [];
  });
  if (found.length)
    return {
      area: "rotate",
      level: "ok",
      text: `rotate: terminal driver: ${found.join(", ")} (terminal = ${rc.terminal})`,
    };
  const names = wanted.map((n) => basename(n)).join(" and ");
  return {
    area: "rotate",
    level: "warn",
    text: `rotate: no terminal driver: ${names} not found on PATH (terminal = ${rc.terminal})`,
    manual:
      "install tmux, or Orca (its command is orca-ide on Linux); TURNO_ORCA and TURNO_TMUX name a program that is not on PATH",
  };
}

/** The pool profiles, how many are logged in, and a clear warning when no session could move anywhere. */
async function poolCheck(
  config: Config,
  rc: RotateConfig,
  env: NodeJS.ProcessEnv,
  loggedIn: NonNullable<RotateCheckOptions["loggedIn"]>,
): Promise<Check> {
  const pool = listProfiles(config, env, "claude").filter(
    (n) => !rc.exclude.includes(n) && (!rc.pool.length || rc.pool.includes(n)),
  );
  const answers = await Promise.all(pool.map(async (name) => ({ name, state: await loggedIn(name, env) })));
  const logged = answers.filter((a) => a.state === true).map((a) => a.name);
  const unknown = answers.filter((a) => a.state === undefined).length;
  // A session moves to a pool profile other than its own: it takes two logged in profiles, and a pool
  // whose logins cannot be told is not called empty.
  const detail = !pool.length
    ? "no Claude Code profile is in the pool"
    : logged.length === 0 && unknown === 0
      ? `none of the ${pool.length} pool profiles is logged in`
      : logged.length === 1 && unknown === 0
        ? `only ${logged[0]} is logged in, and a session needs another to move to`
        : undefined;
  if (detail)
    return {
      area: "rotate",
      level: "warn",
      text: `rotate: no profile to rotate to on this host (${detail})`,
      manual:
        "add Claude Code profiles with turno profile add <name> and log each in; rotate.exclude and rotate.pool in config.toml choose which take part",
    };
  return {
    area: "rotate",
    level: logged.length >= 2 ? "ok" : "info",
    text: `rotate: ${logged.length} of ${pool.length} pool profiles logged in${logged.length ? ` (${logged.join(", ")})` : ""}${unknown ? `, ${unknown} could not be checked` : ""}`,
  };
}

/**
 * The rotate part of `turno doctor`. Without a `[rotate]` table there is none; with `enabled = false` it is
 * one line saying rotate is off; otherwise the table, the service, the terminal driver and the pool.
 */
export async function rotateChecks(
  env: NodeJS.ProcessEnv,
  config: Config,
  opts: RotateCheckOptions = {},
): Promise<Check[]> {
  const { platform = process.platform, loggedIn = loginState } = opts;
  const rc = config.rotate;
  // A host with no [rotate] table does not use rotate: nothing to report.
  if (!rc) return [];
  const off = offReason(config);
  if (off) return [{ area: "rotate", level: "info", text: `rotate is off: ${off}` }];
  return [
    {
      area: "rotate",
      level: "ok",
      text: `rotate: [rotate] table in config.toml (threshold ${rc.threshold}%, terminal ${rc.terminal})`,
    },
    await serviceCheck(env, platform),
    driverCheck(rc, env, platform),
    await poolCheck(config, rc, env, loggedIn),
  ];
}
