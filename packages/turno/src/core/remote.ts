/**
 * The one way turno reaches a host from `[hosts]` in config.toml: one `ssh` with fixed options and
 * one command string, remote output read only between markers and always scrubbed, and a reach
 * that says why a host could not be used.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../cli/io.js";
import type { Config, HostConfig } from "./config.js";
import { paths, writePrivateFile } from "./paths.js";
import { type Dropped, scrubRemote } from "./scrub.js";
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
 * The ssh argv up to the alias: options that never prompt and never write known_hosts, a terminal
 * only for `tty`, `-n` unless stdin is piped, then `--` and the alias. The command string follows.
 */
export function sshArgs(alias: string, o: { tty?: boolean; stdin?: boolean }): string[] {
  return [
    ..."BatchMode=yes StrictHostKeyChecking=yes UpdateHostKeys=no RemoteCommand=none ConnectTimeout=10"
      .split(" ")
      .flatMap((opt) => ["-o", opt]),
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
  /** ssh's stderr, scrubbed. */
  stderr: string;
  /** What the scrubber removed from stderr and from the sections. */
  dropped: Dropped[];
  /** ssh's exit code (the remote script's when it ran); 255 when turno stopped ssh. */
  code: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** Seconds each remote command may run, when the host has `timeout`. */
const REMOTE_TIMEOUT_S = 20;
const SSH_FAILED = 255;
const HOST_KEY = /Host key verification failed|host key is known/;

/**
 * Helpers every script can use, defined before it runs:
 * - `turno_section <name>` starts a section: what the script prints next, up to the next section,
 *   is `sections[<name>]`. Anything printed before the first section is discarded.
 * - `turno_run <command...>` runs a command under `timeout`, when the host has it.
 * - `turno_find` sets `TURNO` to the host's turno: the cached path, `command -v turno`, the usual
 *   install folders, and last the login shell (only asked for the path); returns 1 when none.
 */
function prelude(nonce: string, cachedTurno: string | undefined): string {
  const candidates = [
    ...(cachedTurno ? [quoteSh(cachedTurno)] : []),
    '"$(command -v turno 2>/dev/null)"',
    '"$HOME/.local/bin/turno"',
    '"$HOME/.local/share/pnpm/turno"',
    '"$HOME/.npm-global/bin/turno"',
  ].join(" ");
  return `turno_nonce=${nonce}
turno_section() { printf '\\n<<<turno:%s:%s>>>\\n' "$turno_nonce" "$1"; }
if command -v timeout >/dev/null 2>&1; then
  turno_run() { timeout ${REMOTE_TIMEOUT_S} "$@"; }
else
  turno_run() { "$@"; }
fi
turno_is_exec() { case $1 in /*) [ -f "$1" ] && [ -x "$1" ] ;; *) return 1 ;; esac; }
turno_find() {
  TURNO=
  for turno_p in ${candidates}; do
    if turno_is_exec "$turno_p"; then TURNO=$turno_p; return 0; fi
  done
  if [ -n "\${SHELL:-}" ]; then
    turno_p=$(turno_run "$SHELL" -lc 'command -v turno' </dev/null 2>/dev/null | tail -n 1)
    if turno_is_exec "$turno_p"; then TURNO=$turno_p; return 0; fi
  fi
  return 1
}
`;
}

/** The sections between `<<<turno:<nonce>:<name>>>>` lines; text outside them and an unclosed last one are dropped. */
function parseSections(stdout: string, nonce: string): Record<string, string> {
  const marker = new RegExp(`(?:^|\\n)<<<turno:${nonce}:([\\w-]+)>>>\\n`, "g");
  const sections: Record<string, string> = {};
  let open: { name: string; from: number } | undefined;
  for (const m of stdout.matchAll(marker)) {
    if (open && open.name !== "end") sections[open.name] = stdout.slice(open.from, m.index);
    open = { name: m[1] ?? "", from: m.index + m[0].length };
  }
  return sections;
}

/** Where the turno path found on a host is kept between probes. */
function cacheFile(name: string, env: NodeJS.ProcessEnv): string {
  return join(paths(env).state, "hosts", `${name}.json`);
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
 * Run `script` (a /bin/sh script, see `prelude` for its helpers) on `host` with one ssh. stderr is
 * read as it arrives and ssh is killed at the first authorization link; a local timeout kills it
 * too. Nothing remote is returned unscrubbed.
 */
export function runRemote(
  host: Host,
  script: string,
  o: { env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number },
): Promise<RemoteResult> {
  const nonce = randomBytes(6).toString("hex");
  const full = `${prelude(nonce, cachedTurno(host.name, o.env))}${script}\nturno_section end\n`;
  const piped = o.stdin !== undefined;
  const argv = [...sshArgs(host.ssh, { stdin: piped }), remoteCommand(full)];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let scanFrom = 0;
    let sawAuth = false;
    let timedOut = false;
    let killed = false;
    let spawnError: string | undefined;
    let done = false;

    const child = spawn("ssh", argv, { env: o.env, stdio: [piped ? "pipe" : "ignore", "pipe", "pipe"] });
    const kill = (): void => {
      if (killed) return;
      killed = true;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const finish = (exit: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const err = scrubRemote(spawnError ?? stderr);
      const sections: Record<string, string> = {};
      const dropped = new Set<Dropped>(err.dropped);
      for (const [name, text] of Object.entries(parseSections(stdout, nonce))) {
        const clean = scrubRemote(text);
        sections[name] = clean.text;
        for (const kind of clean.dropped) dropped.add(kind);
      }
      const code = killed || exit === null ? SSH_FAILED : exit;
      let reach: Reach = "yes";
      if (sawAuth || err.dropped.includes("auth-link")) reach = "auth";
      else if (timedOut || spawnError !== undefined) reach = "down";
      else if (code === SSH_FAILED) reach = HOST_KEY.test(err.text) ? "key" : "down";
      resolve({ reach, sections, stderr: err.text, dropped: [...dropped], code });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      // Scan the last complete line and the partial one, so a link split across chunks is still seen.
      if (!sawAuth && scrubRemote(stderr.slice(scanFrom)).dropped.includes("auth-link")) {
        sawAuth = true;
        kill();
      }
      const last = stderr.lastIndexOf("\n");
      if (last > 0) scanFrom = stderr.lastIndexOf("\n", last - 1) + 1;
    });
    child.on("error", (e) => {
      spawnError = `ssh: ${e.message}`;
      finish(null);
    });
    // After turno kills ssh, a child it left (a ProxyCommand) may hold the pipes open: do not wait for them.
    child.on("exit", (exit) => {
      if (killed) finish(exit);
    });
    child.on("close", (exit) => finish(exit));

    if (piped && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(o.stdin);
    }
  });
}

export interface HostProbe {
  reach: Reach;
  home?: string;
  turno?: string;
  turnoVersion?: string;
  browserVersion?: string;
  orcaVersion?: string;
  tmux?: boolean;
  profiles?: string[];
}

/** The version number in a `--version` line, or the trimmed first line when there is none. */
function versionOf(text: string | undefined): string | undefined {
  const line = text?.trim().split("\n", 1)[0]?.trim();
  if (!line) return undefined;
  return /\d+\.\d+\.\d+[\w.+-]*/.exec(line)?.[0] ?? line;
}

function parseJson(text: string | undefined): unknown {
  try {
    return text?.trim() ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The probe: home, turno and its version, turno-browser, Orca, tmux and (on request) profile names. */
function probeScript(profiles: boolean): string {
  return `turno_section home; printf '%s\\n' "$HOME"
turno_find
turno_section turno; if [ -n "$TURNO" ]; then printf '%s\\n' "$TURNO"; fi
if [ -n "$TURNO" ]; then turno_section version; turno_run "$TURNO" version --json 2>/dev/null; fi
turno_b=$(command -v turno-browser 2>/dev/null) || turno_b=
if [ -z "$turno_b" ] && [ -n "$TURNO" ] && turno_is_exec "\${TURNO%/*}/turno-browser"; then turno_b=\${TURNO%/*}/turno-browser; fi
turno_section browser; if [ -n "$turno_b" ]; then turno_run "$turno_b" --version 2>/dev/null; fi
case $(uname -s) in Linux) turno_o=orca-ide ;; *) turno_o=orca ;; esac
turno_o=\${ORCA_CLI_COMMAND:-$turno_o}
turno_section orca; if command -v "$turno_o" >/dev/null 2>&1; then turno_run "$turno_o" --version 2>/dev/null; fi
turno_section tmux; if command -v tmux >/dev/null 2>&1; then echo yes; fi
${profiles ? 'if [ -n "$TURNO" ]; then turno_section profiles; turno_run "$TURNO" profile list --json --no-auth-check 2>/dev/null; fi\n' : ""}`;
}

/** What is on `host`, in one ssh. A found turno path is cached for the next call. */
export async function probeHost(
  host: Host,
  env: NodeJS.ProcessEnv,
  o: { profiles?: boolean } = {},
): Promise<HostProbe> {
  const r = await runRemote(host, probeScript(o.profiles === true), { env });
  if (r.reach !== "yes") return { reach: r.reach };
  const s = r.sections;
  const home = s.home?.trim() || undefined;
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
  if (typeof version?.version === "string") probe.turnoVersion = version.version;
  const browserVersion = versionOf(s.browser);
  if (browserVersion) probe.browserVersion = browserVersion;
  const orcaVersion = versionOf(s.orca);
  if (orcaVersion) probe.orcaVersion = orcaVersion;
  if (Array.isArray(list)) {
    probe.profiles = list.flatMap((p: unknown) =>
      typeof p === "object" && p !== null && typeof (p as { name?: unknown }).name === "string"
        ? [(p as { name: string }).name]
        : [],
    );
  }
  return probe;
}

/** The Orca executable on this machine: ORCA_CLI_COMMAND when set, `orca-ide` on Linux, `orca` elsewhere. */
export function orcaCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
  return platform === "linux" ? "orca-ide" : "orca";
}
