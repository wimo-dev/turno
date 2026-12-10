/**
 * The one way turno reaches a host from `[hosts]` in config.toml: one `ssh` with fixed options and
 * one command string, remote output read only between markers and always scrubbed, and a reach
 * that says why a host could not be used.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Exit } from "../cli/exit.js";
import { UsageError } from "../cli/io.js";
import { type Config, type HostConfig, isValidProfileName } from "./config.js";
import { paths, writePrivateFile } from "./paths.js";
import { type Dropped, authNotice, firstAuthUrl, firstLine, scrubRemote } from "./scrub.js";
import { quoteSh } from "./shquote.js";

/** How a host answered: in, asks to authorize in a browser, host key problem, no answer, or no turno there. */
export type Reach = "yes" | "auth" | "key" | "down" | "no-turno";

export interface Host extends HostConfig {
  name: string;
}

/** The host named `name` in config.toml; a UsageError that lists the known names when there is none. */
export function resolveHost(name: string, config: Config): Host {
  const found = Object.hasOwn(config.hosts, name) ? config.hosts[name] : undefined;
  if (found) return { name, ...found };
  const known = Object.keys(config.hosts);
  throw new UsageError(
    known.length
      ? `unknown host "${name}"; known hosts: ${known.join(", ")}`
      : `unknown host "${name}"; there are no hosts yet, add one with: turno host add <name>`,
  );
}

/**
 * What a host turno did not get into says, and the exit status: 7 (`host_auth`) with `authNotice`,
 * never the link, when it asks to authorize; 6 (`host_unreachable`) for an unknown or changed host
 * key or no answer, with what ssh said when there is a `detail`. Each command adds its own next step.
 */
export function unreached(
  host: { name: string; ssh: string },
  reach: Reach,
  detail?: string,
): { text: string; exit: number } {
  if (reach === "auth") return { text: authNotice(host.name), exit: Exit.hostAuth };
  if (reach === "key")
    return { text: `the host key of ${host.name} (${host.ssh}) is unknown or has changed`, exit: Exit.hostUnreachable };
  return { text: `${host.name} did not answer${detail ? ` (${detail})` : ""}`, exit: Exit.hostUnreachable };
}

/**
 * The ssh argv up to the alias: options that never prompt and never write known_hosts, a terminal
 * only for `tty`, `-n` unless stdin is piped, then `--` and the alias. The command string follows.
 * A bounded call (no terminal) also drops the forwardings ~/.ssh/config sets: a busy local port
 * would otherwise fail it.
 */
export function sshArgs(alias: string, o: { tty?: boolean; stdin?: boolean }): string[] {
  return [
    ..."BatchMode=yes StrictHostKeyChecking=yes UpdateHostKeys=no RemoteCommand=none ConnectTimeout=10"
      .split(" ")
      .flatMap((opt) => ["-o", opt]),
    ...(o.tty ? [] : ["-o", "ClearAllForwardings=yes"]),
    "-o",
    o.tty ? "RequestTTY=force" : "RequestTTY=no",
    ...(o.stdin ? [] : ["-n"]),
    "--",
    alias,
  ];
}

/**
 * The one command string sshd hands to the remote login shell. It holds only fixed words and the
 * base64 of `script`, so bash, zsh, dash and fish all pass it to /bin/sh unchanged; the script
 * itself is decoded and run by /bin/sh (GNU and BusyBox `base64 -d`, older macOS `base64 -D`).
 */
export function remoteCommand(script: string): string {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  return `exec /bin/sh -c 'eval "$(printf %s ${b64} | base64 -d 2>/dev/null || printf %s ${b64} | base64 -D)"'`;
}

export interface RemoteResult {
  reach: Reach;
  /** The scrubbed text of each section the script printed, by name. */
  sections: Record<string, string>;
  /** ssh's stderr, scrubbed, plus turno's own line when the script did not finish. */
  stderr: string;
  /** What the scrubber removed from stderr and from the sections. */
  dropped: Dropped[];
  /**
   * The remote script's own exit status, as ssh passes it on; meaningful only when `reach` is "yes".
   * 255 when ssh failed or turno stopped it.
   */
  code: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const SSH_FAILED = 255;
const HOST_KEY = /Host key verification failed|host key is known/;
const NOT_FINISHED = "turno: the script on the host did not finish (it stopped early, or the host has no base64)";

/** Seconds the remote side may run: two less than the local timeout, so it ends before turno gives up. */
function remoteSeconds(timeoutMs: number): number {
  return Math.max(1, Math.floor(timeoutMs / 1000) - 2);
}

/**
 * What runs before every script. A watchdog kills the whole remote process group (the /bin/sh that
 * sshd started leads it) after `seconds`, since killing the ssh client does not stop a session
 * without a terminal; commands the script runs stay in that group, so it bounds them too. On exit, whatever the script's status, the watchdog is stopped, the end
 * marker closes the open section, and the script's status is kept. Scripts must not set their own
 * EXIT trap. Helpers every script can use:
 * - `turno_section <name>` starts a section: what the script prints next, up to the next section,
 *   is `sections[<name>]`. Anything printed before the first section is discarded.
 * - `turno_find` sets `TURNO` to the host's turno: the cached path, `command -v turno`, the usual
 *   install folders, and last the login shell (only asked for the path); returns 1 when none.
 */
function prelude(nonce: string, seconds: number, cachedTurno: string | undefined): string {
  const candidates = [
    ...(cachedTurno ? [quoteSh(cachedTurno)] : []),
    '"$(command -v turno 2>/dev/null)"',
    '"$HOME/.local/bin/turno"',
    '"$HOME/.local/share/pnpm/turno"',
    '"$HOME/.npm-global/bin/turno"',
  ].join(" ");
  return `(trap 'kill $turno_s 2>/dev/null; exit 0' TERM; sleep ${seconds} & turno_s=$!; wait $turno_s; kill -KILL 0) </dev/null >/dev/null 2>&1 &
turno_watch=$!
turno_nonce=${nonce}
turno_section() { printf '\\n<<<turno:%s:%s>>>\\n' "$turno_nonce" "$1"; }
trap 'turno_rc=$?; kill $turno_watch 2>/dev/null; turno_section end; exit $turno_rc' EXIT
turno_is_exec() { case $1 in /*) [ -f "$1" ] && [ -x "$1" ] ;; *) return 1 ;; esac; }
turno_find() {
  TURNO=
  for turno_p in ${candidates}; do
    if turno_is_exec "$turno_p"; then TURNO=$turno_p; return 0; fi
  done
  if [ -n "\${SHELL:-}" ]; then
    turno_p=$("$SHELL" -lc 'command -v turno' </dev/null 2>/dev/null | tail -n 1)
    if turno_is_exec "$turno_p"; then TURNO=$turno_p; return 0; fi
  fi
  return 1
}
`;
}

/** The sections between `<<<turno:<nonce>:<name>>>>` lines; text outside them and an unclosed last one are dropped. */
function parseSections(stdout: string, nonce: string): { sections: Record<string, string>; ended: boolean } {
  const marker = new RegExp(`(?:^|\\n)<<<turno:${nonce}:([\\w-]+)>>>\\n`, "g");
  const sections: Record<string, string> = {};
  let open: { name: string; from: number } | undefined;
  for (const m of stdout.matchAll(marker)) {
    if (open && open.name !== "end") sections[open.name] = stdout.slice(open.from, m.index);
    open = { name: m[1] ?? "", from: m.index + m[0].length };
  }
  return { sections, ended: open?.name === "end" };
}

/** Process groups of the ssh calls still running: they end when turno exits or is stopped. */
const liveGroups = new Set<number>();
/** The status turno exits with when a signal stops it during a call, as shells report it. */
const SIGNAL_STATUS: Readonly<Record<string, number>> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

function killLiveGroups(): void {
  for (const pid of liveGroups) killGroup(pid);
}

function stopOnSignal(signal: NodeJS.Signals): void {
  killLiveGroups();
  process.exit(SIGNAL_STATUS[signal] ?? 1);
}

/** ssh calls started and not finished yet, one still spawning included. */
let liveCalls = 0;

/**
 * Start a call. The exit hook and the signal handlers are there only while a call runs, so turno
 * behaves as it always does when none is live. They go in before ssh is spawned: a signal that
 * landed between the spawn and the handlers would end turno by its default action and leave the
 * detached ssh running. Node runs a handler only after the synchronous code under way, so the
 * group added right after the spawn is always there for it to kill.
 */
function startCall(): void {
  if (liveCalls++ > 0) return;
  process.on("exit", killLiveGroups);
  for (const signal of Object.keys(SIGNAL_STATUS)) process.on(signal, stopOnSignal);
}

function endCall(pid: number | undefined): void {
  if (pid !== undefined) liveGroups.delete(pid);
  if (--liveCalls > 0) return;
  process.off("exit", killLiveGroups);
  for (const signal of Object.keys(SIGNAL_STATUS)) process.off(signal, stopOnSignal);
}

/** Where the turno path found on a host is kept between probes. */
function cacheFile(name: string, env: NodeJS.ProcessEnv): string {
  return join(paths(env).state, "hosts", `${name}.json`);
}

/** Forget the turno path cached for `name`, when the host leaves config.toml. */
export function forgetHost(name: string, env: NodeJS.ProcessEnv): void {
  rmSync(cacheFile(name, env), { force: true });
}

function cachedTurno(name: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const v = JSON.parse(readFileSync(cacheFile(name, env), "utf8")) as { turno?: unknown };
    return typeof v.turno === "string" && v.turno.startsWith("/") ? v.turno : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run `script` (a /bin/sh script, see `prelude` for its helpers) on `host` with one ssh, bounded on
 * both ends: the remote side kills its own process group two seconds before the local timeout, and
 * the local timeout kills ssh's process group (a ProxyCommand with it) and resolves without waiting
 * for pipes a leftover child may hold. stderr is read as it arrives and ssh is killed at the first
 * authorization link. Nothing remote is returned unscrubbed.
 *
 * `onAuthUrl` is only for `turno host doctor --open`: it receives the first authorization link
 * whole, once, before ssh is stopped; with it, ssh is stopped only once a complete line carries
 * that link. The link reaches nothing else: the result holds it no more than without the option.
 */
export function runRemote(
  host: Host,
  script: string,
  o: { env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number; onAuthUrl?: (url: string) => void },
): Promise<RemoteResult> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nonce = randomBytes(6).toString("hex");
  const full = `${prelude(nonce, remoteSeconds(timeoutMs), cachedTurno(host.name, o.env))}${script}\n`;
  const piped = o.stdin !== undefined;
  const argv = [...sshArgs(host.ssh, { stdin: piped }), remoteCommand(full)];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let scanFrom = 0;
    let sawAuth = false;
    let timedOut = false;
    let killed = false;
    /** ssh's own exit: undefined while it runs, null when a signal ended it. */
    let exited: number | null | undefined;
    let spawnError: string | undefined;
    let done = false;

    // Its own process group, so a kill reaches a ProxyCommand ssh started too. A terminal's Ctrl-C
    // no longer reaches it, so turno kills the group when it exits or is stopped (startCall).
    startCall();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("ssh", argv, {
        env: o.env,
        detached: true,
        stdio: [piped ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (e) {
      endCall(undefined);
      throw e;
    }
    const pid = child.pid;
    if (pid !== undefined) liveGroups.add(pid);
    const killSsh = (): void => {
      if (pid !== undefined) killGroup(pid);
    };
    const kill = (): void => {
      if (killed || exited !== undefined) return;
      killed = true;
      killSsh();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      // ssh may be gone already while a child it left holds the pipes: stop that group and answer now.
      killSsh();
      finish();
    }, timeoutMs);

    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      endCall(pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const err = scrubRemote(spawnError ?? stderr);
      const parsed = parseSections(stdout, nonce);
      const sections: Record<string, string> = {};
      const dropped = new Set<Dropped>(err.dropped);
      for (const [name, text] of Object.entries(parsed.sections)) {
        const clean = scrubRemote(text);
        sections[name] = clean.text;
        for (const kind of clean.dropped) dropped.add(kind);
      }
      const code = killed || exited === null || exited === undefined ? SSH_FAILED : exited;
      let reach: Reach = "down";
      let note = "";
      if (sawAuth || err.dropped.includes("auth-link")) reach = "auth";
      else if (parsed.ended) reach = "yes";
      else if (code === SSH_FAILED && !timedOut && spawnError === undefined && HOST_KEY.test(err.text)) reach = "key";
      else if (code !== SSH_FAILED) note = NOT_FINISHED;
      const text = note ? (err.text.trimEnd() ? `${err.text.trimEnd()}\n${note}` : note) : err.text;
      resolve({ reach, sections, stderr: text, dropped: [...dropped], code });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      // Scan the last complete line and the partial one, so a link split across chunks is still seen.
      // To hand the link on, wait for the line that ends it: a cut link would open the wrong page.
      const found = o.onAuthUrl
        ? !sawAuth && firstAuthUrl(stderr.slice(0, stderr.lastIndexOf("\n") + 1))
        : !sawAuth && scrubRemote(stderr.slice(scanFrom)).dropped.includes("auth-link");
      if (found) {
        sawAuth = true;
        if (typeof found === "string") o.onAuthUrl?.(found);
        kill();
        // ssh is gone and a child it left still writes: answer now.
        if (exited !== undefined) {
          killSsh();
          finish();
        }
      }
      const last = stderr.lastIndexOf("\n");
      if (last > 0) scanFrom = stderr.lastIndexOf("\n", last - 1) + 1;
    });
    child.on("error", (e) => {
      spawnError = `ssh: ${e.message}`;
      finish();
    });
    child.on("exit", (code) => {
      exited = code;
      // After turno kills ssh, a child it left may hold the pipes open: do not wait for them.
      if (killed) finish();
    });
    child.on("close", () => finish());

    if (piped && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(o.stdin);
    }
  });
}

export interface HostProbe {
  reach: Reach;
  /** When the host was not reached: the first line of what ssh said, scrubbed. */
  detail?: string;
  home?: string;
  turno?: string;
  turnoVersion?: string;
  browserVersion?: string;
  orcaVersion?: string;
  tmux?: boolean;
  /** The profile names on the host; undefined when they could not be read, which is not the same as none. */
  profiles?: string[];
}

/** The version number in a `--version` line, or the trimmed first line when there is none. */
export function versionOf(text: string | undefined): string | undefined {
  const line = text?.trim().split("\n", 1)[0]?.trim();
  if (!line) return undefined;
  return /\d+\.\d+\.\d+[\w.+-]*/.exec(line)?.[0] ?? line;
}

/** `text` as JSON; undefined when it is empty or does not parse. */
export function parseJson(text: string | undefined): unknown {
  try {
    return text?.trim() ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `path` is absolute and on one line: the only form a home or a file path from a host is used in. */
export function isAbsoluteLine(path: string): boolean {
  return /^\/[^\r\n]*$/.test(path);
}

/**
 * A version number and nothing else. JSON a host sends is scrubbed as text, and decoding it can turn
 * `\/` and `\u` escapes back into a link or a terminal escape, so a decoded value is kept only in this shape.
 */
const VERSION = /^\d+\.\d+\.\d+[\w.+-]*$/;

/**
 * The profile names on the host. `--no-auth-check` skips the sign-in check, and a turno released
 * before it refuses the option and prints nothing, so that one is asked plainly.
 */
const PROFILES_SCRIPT = `if [ -n "$TURNO" ]; then
  turno_l=$("$TURNO" profile list --json --no-auth-check 2>/dev/null) || turno_l=$("$TURNO" profile list --json 2>/dev/null) || turno_l=
  turno_section profiles; printf '%s\\n' "$turno_l"
fi
`;

/** The probe: home, turno and its version, turno-browser, Orca, tmux and (on request) profile names. */
function probeScript(profiles: boolean): string {
  return `turno_section home; printf '%s\\n' "$HOME"
turno_find
turno_section turno; if [ -n "$TURNO" ]; then printf '%s\\n' "$TURNO"; fi
if [ -n "$TURNO" ]; then turno_section version; "$TURNO" version --json 2>/dev/null; fi
turno_b=$(command -v turno-browser 2>/dev/null) || turno_b=
if [ -z "$turno_b" ] && [ -n "$TURNO" ] && turno_is_exec "\${TURNO%/*}/turno-browser"; then turno_b=\${TURNO%/*}/turno-browser; fi
turno_section browser; if [ -n "$turno_b" ]; then "$turno_b" --version 2>/dev/null; fi
case $(uname -s) in Linux) turno_o=orca-ide ;; *) turno_o=orca ;; esac
turno_o=\${ORCA_CLI_COMMAND:-$turno_o}
turno_section orca; if command -v "$turno_o" >/dev/null 2>&1; then "$turno_o" --version 2>/dev/null; fi
turno_section tmux; if command -v tmux >/dev/null 2>&1; then echo yes; fi
${profiles ? PROFILES_SCRIPT : ""}`;
}

/** What is on `host`, in one ssh. A found turno path is cached for the next call. */
export async function probeHost(
  host: Host,
  env: NodeJS.ProcessEnv,
  o: { profiles?: boolean } = {},
): Promise<HostProbe> {
  const r = await runRemote(host, probeScript(o.profiles === true), { env });
  if (r.reach !== "yes") {
    // An authorization step has nothing to add: its notice is `authNotice`, never ssh's own words.
    const detail = r.reach === "auth" ? undefined : firstLine(r.stderr);
    return { reach: r.reach, ...(detail ? { detail } : {}) };
  }
  const s = r.sections;
  // An absolute path on one line only: a home is written to config.toml and maps folders as it is read.
  const reported = s.home?.trim();
  const home = reported && isAbsoluteLine(reported) ? reported : undefined;
  const turno = s.turno?.trim() || undefined;
  if (!turno) return { reach: "no-turno", ...(home ? { home } : {}) };
  if (cachedTurno(host.name, env) !== turno) {
    writePrivateFile(cacheFile(host.name, env), `${JSON.stringify({ turno })}\n`, env);
  }
  const version = parseJson(s.version) as { version?: unknown } | undefined;
  const list = parseJson(s.profiles);
  const probe: HostProbe = {
    reach: "yes",
    ...(home ? { home } : {}),
    turno,
    tmux: s.tmux?.trim() === "yes",
  };
  if (typeof version?.version === "string" && VERSION.test(version.version)) probe.turnoVersion = version.version;
  const browserVersion = versionOf(s.browser);
  if (browserVersion) probe.browserVersion = browserVersion;
  const orcaVersion = versionOf(s.orca);
  if (orcaVersion) probe.orcaVersion = orcaVersion;
  if (Array.isArray(list)) {
    // Names turno itself would accept: what a host sends is used only in that shape.
    probe.profiles = list.flatMap((p: unknown) => {
      const name = typeof p === "object" && p !== null ? (p as { name?: unknown }).name : undefined;
      return typeof name === "string" && isValidProfileName(name) ? [name] : [];
    });
  }
  return probe;
}

/** The Orca executable on this machine: ORCA_CLI_COMMAND when set, `orca-ide` on Linux, `orca` elsewhere. */
export function orcaCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
  return platform === "linux" ? "orca-ide" : "orca";
}
