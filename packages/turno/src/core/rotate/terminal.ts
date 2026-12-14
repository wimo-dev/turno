import { execFile } from "node:child_process";
import { orcaCommand, parseJson } from "../remote.js";
import { firstLine } from "../scrub.js";
import type { TerminalRef } from "./sessions.js";

/**
 * The terminals that host sessions, behind one interface: type text into one, ask whether it still
 * exists, open another. Each call runs the program of the terminal (Orca or tmux) with an argument
 * list, never a shell, so text reaches the terminal exactly as written.
 */

export interface TerminalDriver {
  /**
   * Type `text` into the terminal and press Enter. A newline would submit early, so each run of line breaks
   * becomes one space. Orca then waits for the prompt to start a turn, unless `waitSubmit` is false: `/exit`
   * and a line typed into a shell start none.
   */
  send(ref: TerminalRef, text: string, opts?: { waitSubmit?: boolean }): Promise<void>;
  /** Whether the terminal still exists. Rejects when that cannot be told (the program did not run or did not answer). */
  alive(ref: TerminalRef): Promise<boolean>;
  /**
   * Open a terminal in `cwd` that runs `command`, next to the one this driver was made for. `id` (a session
   * id) names a tmux session when none is left to hold the window.
   */
  create(cwd: string, title: string, command: string, id?: string): Promise<TerminalRef>;
}

type TmuxRef = Extract<TerminalRef, { kind: "tmux" }>;

/**
 * The Orca executable: TURNO_ORCA, then ORCA_CLI_COMMAND, then `orca-ide` on Linux and `orca` elsewhere.
 * Chosen by environment and platform, never by running a candidate: on Linux the bare `orca` is
 * usually the screen reader, and running it starts speech.
 */
export function orcaExecutable(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return env.TURNO_ORCA || orcaCommand(env, platform);
}

/** The tmux executable: TURNO_TMUX, then `tmux`. */
export function tmuxExecutable(env: NodeJS.ProcessEnv): string {
  return env.TURNO_TMUX || "tmux";
}

/** Orca waits up to this long, after Enter, to see the prompt start a turn; it never resends. */
const WAIT_SUBMIT_SECONDS = 10;
/** A call gets this long; a send also waits for the turn to start. */
const CALL_MS = 15_000;
const SEND_MS = (WAIT_SUBMIT_SECONDS + 20) * 1000;
const MAX_OUTPUT = 1024 * 1024;

interface Run {
  /** Exit status of a program that ran. */
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a program with no stdin and a time limit. Rejects when it cannot start or does not answer in time; a nonzero exit is a result. */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr });
        const code = (error as NodeJS.ErrnoException).code;
        if (typeof code === "number") return resolve({ code, stdout, stderr });
        reject(
          new Error(
            error.killed
              ? `${cmd} did not answer within ${timeoutMs / 1000} s`
              : `could not run ${cmd}: ${error.message}`,
          ),
        );
      },
    );
    child.stdin?.end();
  });
}

/** Why a call failed, in one line: what the program printed to stderr, else the code of the error Orca printed as JSON. */
function why(r: Run): string {
  const error = (parseJson(r.stdout) as { error?: { code?: unknown } } | undefined)?.error;
  const code = typeof error?.code === "string" ? error.code : undefined;
  return firstLine(r.stderr) ?? code ?? `exit ${r.code}`;
}

/** Newlines would submit the prompt before it is whole: each run of them becomes one space. */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

/** What `orca terminal create --json` prints: the handle is under `result.terminal`, or directly under `result`. */
type CreateReply = { result?: { terminal?: { handle?: unknown }; handle?: unknown } };

function orcaDriver(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): TerminalDriver {
  const cmd = () => orcaExecutable(env, platform);
  const handleOf = (ref: TerminalRef): string => {
    if (ref.kind !== "orca") throw new Error("not an Orca terminal");
    return ref.handle;
  };
  return {
    async send(ref, text, opts) {
      const c = cmd();
      const wait = opts?.waitSubmit !== false;
      const r = await run(
        c,
        [
          "terminal",
          "send",
          "--terminal",
          handleOf(ref),
          "--text",
          oneLine(text),
          "--enter",
          ...(wait ? ["--wait-submit", String(WAIT_SUBMIT_SECONDS)] : []),
          "--json",
        ],
        env,
        wait ? SEND_MS : CALL_MS,
      );
      if (r.code !== 0) throw new Error(`${c} terminal send failed: ${why(r)}`);
    },

    async alive(ref) {
      const r = await run(cmd(), ["terminal", "show", "--terminal", handleOf(ref), "--json"], env, CALL_MS);
      return r.code === 0;
    },

    async create(cwd, title, command) {
      const c = cmd();
      // --keep-open: a terminal made from the background watcher must outlive the watcher.
      const r = await run(
        c,
        [
          "terminal",
          "create",
          "--worktree",
          `path:${cwd}`,
          "--title",
          title,
          "--command",
          command,
          "--keep-open",
          "--json",
        ],
        env,
        CALL_MS,
      );
      if (r.code !== 0) throw new Error(`${c} terminal create failed: ${why(r)}`);
      const result = (parseJson(r.stdout) as CreateReply | undefined)?.result;
      const handle = result?.terminal?.handle ?? result?.handle;
      if (typeof handle !== "string" || !handle) throw new Error(`${c} terminal create returned no terminal handle`);
      return { kind: "orca", handle };
    },
  };
}

/** `home` is the terminal this driver was made for: new windows open in its session and on its socket. */
function tmuxDriver(env: NodeJS.ProcessEnv, home: TmuxRef): TerminalDriver {
  const cmd = () => tmuxExecutable(env);
  /**
   * Every call names the ref's own socket; a ref without one uses tmux's default. A server that `create`
   * starts takes the call's environment, and so does the session in it: not the mark of the service.
   */
  const call = (socket: string | undefined, args: string[], ms = CALL_MS) => {
    const { TURNO_ROTATE_SERVICE: _, ...clean } = env;
    return run(cmd(), [...(socket ? ["-S", socket] : []), ...args], clean, ms);
  };
  const paneOf = (ref: TerminalRef): TmuxRef => {
    if (ref.kind !== "tmux") throw new Error("not a tmux pane");
    return ref;
  };
  return {
    async send(ref, text) {
      const { pane, socket } = paneOf(ref);
      // -l types the text as written; "--" keeps text that begins with "-" from being read as options.
      const typed = await call(socket, ["send-keys", "-t", pane, "-l", "--", oneLine(text)]);
      if (typed.code !== 0) throw new Error(`${cmd()} send-keys failed: ${why(typed)}`);
      const enter = await call(socket, ["send-keys", "-t", pane, "Enter"]);
      if (enter.code !== 0) throw new Error(`${cmd()} send-keys failed: ${why(enter)}`);
    },

    async alive(ref) {
      const { pane, socket } = paneOf(ref);
      return (await call(socket, ["display-message", "-p", "-t", pane, "#{pane_id}"])).code === 0;
    },

    async create(cwd, title, command, id) {
      // The terminal usually closed with the session, so its pane is gone. Then the window goes into the
      // pane's session when that still exists, and into a session of its own when it does not.
      const paneGone = (await call(home.socket, ["display-message", "-p", "-t", home.pane, "#{pane_id}"])).code !== 0;
      let verb: "new-window" | "new-session";
      let where: string[];
      if (!paneGone) {
        // -a with a pane as target opens the window after that pane's window, in that pane's session.
        verb = "new-window";
        where = ["-d", "-a", "-t", home.pane];
      } else if (home.session && (await call(home.socket, ["has-session", "-t", home.session])).code === 0) {
        // `<session>:` names the session alone, so the window takes the next free index.
        verb = "new-window";
        where = ["-d", "-t", `${home.session}:`];
      } else {
        const short = (id ?? "").replace(/\W/g, "").slice(0, 8);
        verb = "new-session";
        where = ["-d", "-s", short ? `turno-rotate-${short}` : "turno-rotate"];
      }
      // -d keeps the window the person is in; -P -F prints the new pane, which is the handle people address.
      const r = await call(home.socket, [verb, ...where, "-c", cwd, "-n", title, "-P", "-F", "#{pane_id}", command]);
      if (r.code !== 0) throw new Error(`${cmd()} ${verb} failed: ${why(r)}`);
      const pane = r.stdout.trim();
      if (!/^%\d+$/.test(pane)) throw new Error(`${cmd()} ${verb} did not name the new pane`);
      return { kind: "tmux", pane, ...(home.socket ? { socket: home.socket } : {}) };
    },
  };
}

/**
 * The driver for the terminal `ref` names, or undefined when there is none: no ref, or a setting that
 * excludes its kind (`orca` with a tmux pane, `tmux` with an Orca terminal). `auto` follows the ref.
 * `platform` is only for choosing the Orca executable.
 */
export function driverFor(
  ref: TerminalRef | undefined,
  setting: "auto" | "orca" | "tmux",
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): TerminalDriver | undefined {
  if (!ref || (setting !== "auto" && setting !== ref.kind)) return undefined;
  return ref.kind === "orca" ? orcaDriver(env, platform) : tmuxDriver(env, ref);
}
