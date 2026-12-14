import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Config } from "../config.js";
import { paths, profileDir } from "../paths.js";
import { type LiveSession, liveSessions } from "../sessions.js";
import { findTranscript, transcriptCwd } from "../transcript.js";

/**
 * The live sessions `turno rotate` can move, and the terminal that hosts each one. Reads the
 * session files and, for each session, the environment of its process; changes nothing.
 */

/** Where a session's terminal is, in the words of the program that owns it. */
export type TerminalRef = { kind: "orca"; handle: string } | { kind: "tmux"; pane: string; socket?: string };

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
  /** Undefined when nothing says where the session runs: rotate records it and skips it. */
  terminal: TerminalRef | undefined;
}

/** The only variables read from a process: the ones that say which terminal hosts it. */
const TERMINAL_VARS = new Set(["ORCA_TERMINAL_HANDLE", "TMUX_PANE", "TMUX"]);

/** Terminal variables from a `/proc/<pid>/environ` buffer: `KEY=value` entries separated by NUL. */
export function parseEnviron(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of raw.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    // The first entry of a name wins, as it does for getenv.
    if (TERMINAL_VARS.has(key) && out[key] === undefined) out[key] = entry.slice(eq + 1);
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
    if (TERMINAL_VARS.has(key) && out[key] === undefined) out[key] = word.slice(eq + 1);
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

/** `TMUX` is `<socket path>,<server pid>,<session index>`. */
function tmuxSocket(tmux: string | undefined): string | undefined {
  return /^(.+),\d+,\d+$/.exec(tmux ?? "")?.[1];
}

/**
 * A tmux pane wins over an Orca handle: the pane is the innermost terminal and addresses the exact
 * pane, while text typed through the Orca handle reaches whichever pane of that terminal is active.
 */
function terminalOf(vars: Record<string, string> | undefined): TerminalRef | undefined {
  if (!vars) return undefined;
  if (vars.TMUX_PANE) {
    const socket = tmuxSocket(vars.TMUX);
    return { kind: "tmux", pane: vars.TMUX_PANE, ...(socket ? { socket } : {}) };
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
 * or the desktop app are left out: whatever started them owns their lifecycle.
 */
export function rotatableSessions(
  env: NodeJS.ProcessEnv,
  config: Config,
  readEnv: (pid: number) => Record<string, string> | undefined = processEnv,
): RotatableSession[] {
  const out: RotatableSession[] = [];
  for (const s of liveSessions(env, config)) {
    if (s.kind !== "interactive" || s.entrypoint !== "cli" || !s.profile || !s.sessionId) continue;
    out.push({
      sessionId: s.sessionId,
      pid: s.pid,
      profile: s.profile,
      cwd: s.cwd,
      firstCwd: firstCwdOf(env, s.profile, s),
      status: s.status,
      name: s.name,
      terminal: terminalOf(readEnv(s.pid)),
    });
  }
  return out;
}
