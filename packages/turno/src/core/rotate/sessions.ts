import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Config } from "../config.js";
import { paths, profileDir } from "../paths.js";
import { profileFromConfigDir } from "../profiles.js";
import { type LiveSession, liveSessions, parseProcStart } from "../sessions.js";
import { findTranscript, transcriptCwd } from "../transcript.js";

/**
 * The live sessions `turno rotate` can move, and the terminal that hosts each one. Reads the
 * session files and, for each session, the environment of its process; changes nothing.
 */

/** Where a session's terminal is, in the words of the program that owns it. */
export type TerminalRef =
  | { kind: "orca"; handle: string }
  /** `session` is the tmux session id (`$3`) of the pane, so a window can still be opened when the pane is gone. */
  | { kind: "tmux"; pane: string; socket?: string; session?: string };

export interface RotatableSession {
  sessionId: string;
  pid: number;
  profile: string;
  /** Folder of the session now. */
  cwd: string;
  /** Folder the session began in, which `claude --resume` needs; the session's `cwd` without a transcript. */
  firstCwd: string;
  status: string;
  name: string;
  /** When the process started, as the session file says (Claude Code's `procStart`); tells a reused pid apart. */
  procStart?: string;
  /**
   * True when nothing confirms `profile`: no launcher record, and the process's CLAUDE_CONFIG_DIR does not
   * name the profile it was given. rotate skips such a session: it could run under an excluded account.
   */
  profileUnknown?: boolean;
  /** Undefined when nothing says where the session runs: rotate records it and skips it. */
  terminal: TerminalRef | undefined;
}

/** The only variables read from a process: the ones that say which terminal hosts it, and its config folder. */
const PROCESS_VARS = new Set(["ORCA_TERMINAL_HANDLE", "TMUX_PANE", "TMUX", "CLAUDE_CONFIG_DIR"]);

/** Terminal variables from a `/proc/<pid>/environ` buffer: `KEY=value` entries separated by NUL. */
export function parseEnviron(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of raw.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    // The first entry of a name wins, as it does for getenv.
    if (PROCESS_VARS.has(key) && out[key] === undefined) out[key] = entry.slice(eq + 1);
  }
  return out;
}

/**
 * Terminal variables from `ps -E -ww -o command=`, which prints the command line and then the
 * environment as `KEY=value` words. Values hold no spaces here. Undefined when ps printed nothing.
 */
export function parsePsEnv(line: string): Record<string, string> | undefined {
  const words = line.trim().split(/\s+/);
  if (words.length === 1 && words[0] === "") return undefined;
  const out: Record<string, string> = {};
  for (const word of words) {
    const eq = word.indexOf("=");
    if (eq <= 0) continue;
    const key = word.slice(0, eq);
    if (PROCESS_VARS.has(key) && out[key] === undefined) out[key] = word.slice(eq + 1);
  }
  return out;
}

/**
 * The terminal variables of a running process: Linux reads `/proc/<pid>/environ`, macOS asks ps.
 * Undefined when it cannot be read (the process ended, or belongs to another user).
 */
export function processEnv(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (platform === "linux") return parseEnviron(readFileSync(`/proc/${pid}/environ`, "utf8"));
    if (platform === "darwin") {
      const out = execFileSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return parsePsEnv(out);
    }
  } catch {
    // ended between the session file and now, or not ours to read
  }
  return undefined;
}

/** `TMUX` is `<socket path>,<server pid>,<session id number>`: the socket, and the id tmux writes as `$<number>`. */
function tmuxServer(tmux: string | undefined): { socket?: string; session?: string } {
  const m = /^(.+),\d+,(\d+)$/.exec(tmux ?? "");
  return m?.[1] && m[2] ? { socket: m[1], session: `$${m[2]}` } : {};
}

/**
 * A tmux pane wins over an Orca handle: the pane is the innermost terminal and addresses the exact
 * pane, while text typed through the Orca handle reaches whichever pane of that terminal is active.
 */
function terminalOf(vars: Record<string, string> | undefined): TerminalRef | undefined {
  if (!vars) return undefined;
  if (vars.TMUX_PANE) {
    const { socket, session } = tmuxServer(vars.TMUX);
    return { kind: "tmux", pane: vars.TMUX_PANE, ...(socket ? { socket } : {}), ...(session ? { session } : {}) };
  }
  if (vars.ORCA_TERMINAL_HANDLE) return { kind: "orca", handle: vars.ORCA_TERMINAL_HANDLE };
  return undefined;
}

/**
 * Where the session began: the first folder in its transcript. The profile's own folder comes first,
 * then the hub, where the system profile and profiles that share `projects` keep theirs.
 */
function firstCwdOf(env: NodeJS.ProcessEnv, profile: string, s: LiveSession): string {
  for (const dir of new Set([profileDir(profile, env), paths(env).hub])) {
    try {
      const file = findTranscript(dir, s.sessionId);
      const cwd = file ? transcriptCwd(file) : undefined;
      if (cwd) return cwd;
    } catch {
      // unreadable folder or transcript: try the next, then the session's own cwd
    }
  }
  return s.cwd;
}

/**
 * Interactive Claude Code sessions in a terminal, on a known profile. Sessions started with `-p`, the SDK
 * or the desktop app are left out: whatever started them owns their lifecycle. A session without a
 * launcher record is given the system profile; it is marked `profileUnknown` unless its CLAUDE_CONFIG_DIR
 * (unset meaning the hub) says the same. `readEnv` gets the pid and
 * the session's `procStart`, so a cache can tell a reused pid apart; `firstCwds` keeps the first folder of
 * each session id between calls, since a transcript is long to read.
 */
export function rotatableSessions(
  env: NodeJS.ProcessEnv,
  config: Config,
  readEnv: (pid: number, procStart?: string) => Record<string, string> | undefined = (pid) => processEnv(pid),
  firstCwds?: Map<string, string>,
): RotatableSession[] {
  const out: RotatableSession[] = [];
  for (const s of liveSessions(env, config)) {
    if (s.kind !== "interactive" || s.entrypoint !== "cli" || !s.profile || !s.sessionId) continue;
    let firstCwd = firstCwds?.get(s.sessionId);
    if (firstCwd === undefined) {
      firstCwd = firstCwdOf(env, s.profile, s);
      firstCwds?.set(s.sessionId, firstCwd);
    }
    const vars = readEnv(s.pid, s.procStart);
    const known =
      s.source === "record" ||
      (vars !== undefined && profileFromConfigDir(vars.CLAUDE_CONFIG_DIR, config, env) === s.profile);
    out.push({
      sessionId: s.sessionId,
      pid: s.pid,
      profile: s.profile,
      cwd: s.cwd,
      firstCwd,
      status: s.status,
      name: s.name,
      ...(s.procStart ? { procStart: s.procStart } : {}),
      ...(known ? {} : { profileUnknown: true }),
      terminal: terminalOf(vars),
    });
  }
  return out;
}

/**
 * When a running process started, in epoch milliseconds, from `ps -o lstart=` (local time, to the second).
 * Undefined when it cannot be read: the process ended, or ps did not answer.
 */
export function processStartMs(pid: number): number | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 5000,
      // English month names; the time zone stays this process's, as ps prints local time.
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseProcStart(out.trim())?.local;
  } catch {
    return undefined;
  }
}

/** How far apart the start a session file names and the start ps reads may be for one process. */
const SLACK_MS = 120_000;

/**
 * Whether the process that started at `startMs` is the one a session file names with `procStart`. Claude
 * Code writes it in UTC (local time is accepted too), to the second; 120 s of slack, as run records get,
 * absorbs clock steps and how each side reads the start, and a reused pid starts long after the session
 * did. When either is unknown nothing says the pid was reused, so it counts as the same process: a
 * running copy is never overlooked.
 */
export function sameProcess(procStart: string | undefined, startMs: number | undefined): boolean {
  const named = parseProcStart(procStart ?? "");
  if (!named || startMs === undefined) return true;
  return Math.min(Math.abs(named.utc - startMs), Math.abs(named.local - startMs)) < SLACK_MS;
}

/**
 * Whether the process that started at `startMs` began after the one a session file names, past the slack
 * under either reading: proof that the pid was given to another process. Unknown is no proof.
 */
export function startedLater(procStart: string | undefined, startMs: number | undefined): boolean {
  const named = parseProcStart(procStart ?? "");
  if (!named || startMs === undefined) return false;
  return startMs - Math.max(named.utc, named.local) >= SLACK_MS;
}
