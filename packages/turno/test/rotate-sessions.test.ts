import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/core/config.js";
import {
  type RotatableSession,
  type TerminalRef,
  parseEnviron,
  parsePsEnv,
  processEnv,
  rotatableSessions,
} from "../src/core/rotate/sessions.js";
import { transcriptCwd } from "../src/core/transcript.js";
import { killAndWait } from "./helpers/wait.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");
/** Claude Code's `procStart`, in UTC: what the launcher's run record is matched against. */
function procStartNow(): string {
  const d = new Date();
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2)} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

let sb: Sandbox;
let children: ChildProcess[] = [];
beforeEach(() => {
  sb = sandbox();
});
afterEach(async () => {
  await Promise.all(children.map((c) => killAndWait(c)));
  children = [];
  sb.cleanup();
});

/** A live process with a session file; `profile` goes in the launcher's run record. */
function live(
  id: string,
  { profile, ...extra }: { profile?: string } & Record<string, unknown> = {},
): { pid: number; sessionId: string } {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(child);
  const pid = child.pid!;
  sb.write(
    `.claude/sessions/${pid}.json`,
    JSON.stringify({
      pid,
      sessionId: id,
      cwd: "/w/acme",
      kind: "interactive",
      entrypoint: "cli",
      status: "idle",
      name: id,
      procStart: procStartNow(),
      ...extra,
    }),
  );
  if (profile) sb.write(`.local/state/turno/run/${pid}`, `${profile}\n`);
  return { pid, sessionId: id };
}

const config = (text = "") => parseConfig(text, "config.toml", sb.env);
const ids = (list: RotatableSession[]) => list.map((s) => s.sessionId).sort();

describe("rotatableSessions", () => {
  it("keeps only interactive sessions of a known profile", () => {
    live("keep", { profile: "work" });
    live("print-mode", { profile: "work", kind: "print" });
    live("sdk", { profile: "work", kind: "sdk", entrypoint: "sdk-cli" });
    live("desktop", { profile: "work", entrypoint: "claude-desktop" });
    live("no-profile"); // no run record and no system profile: nobody owns it
    expect(ids(rotatableSessions(sb.env, config(), () => undefined))).toEqual(["keep"]);
    // The system profile owns sessions that have no run record.
    expect(ids(rotatableSessions(sb.env, config('system = "personal"'), () => undefined))).toEqual([
      "keep",
      "no-profile",
    ]);
  });

  it("marks the profile unknown for a session without a record whose config folder is not the system profile's", () => {
    const unset = live("unset");
    const hub = live("hub");
    const other = live("other");
    const unread = live("unread");
    const recorded = live("recorded", { profile: "work" });
    const table: Record<number, Record<string, string> | undefined> = {
      [unset.pid]: {},
      [hub.pid]: { CLAUDE_CONFIG_DIR: `${sb.home}/.claude` },
      [other.pid]: { CLAUDE_CONFIG_DIR: `${sb.home}/.claude-side` },
      [unread.pid]: undefined,
      [recorded.pid]: { CLAUDE_CONFIG_DIR: `${sb.home}/.claude-side` },
    };
    const unknown = Object.fromEntries(
      rotatableSessions(sb.env, config('system = "personal"'), (pid) => table[pid]).map((s) => [
        s.sessionId,
        s.profileUnknown ?? false,
      ]),
    );
    expect(unknown).toEqual({ unset: false, hub: false, other: true, unread: true, recorded: false });
  });

  it("carries what rotate needs to know about each session", () => {
    live("s1", { profile: "work", cwd: "/w/acme/sub", status: "busy", name: "feature" });
    const [s] = rotatableSessions(sb.env, config(), () => undefined);
    expect(s).toMatchObject({
      sessionId: "s1",
      profile: "work",
      cwd: "/w/acme/sub",
      status: "busy",
      name: "feature",
      terminal: undefined,
    });
    expect(s!.pid).toBeGreaterThan(0);
  });

  it("finds the terminal from the tmux pane, its socket and session, else the Orca handle", () => {
    const orca = live("orca", { profile: "work" });
    const both = live("both", { profile: "work" });
    const tmux = live("tmux", { profile: "work" });
    const bare = live("bare", { profile: "work" });
    const none = live("none", { profile: "work" });
    const gone = live("gone", { profile: "work" });
    const table: Record<number, Record<string, string> | undefined> = {
      [orca.pid]: { ORCA_TERMINAL_HANDLE: "term_1" },
      [both.pid]: { ORCA_TERMINAL_HANDLE: "term_2", TMUX_PANE: "%2", TMUX: "/tmp/tmux-1000/default,10,0" },
      [tmux.pid]: { TMUX_PANE: "%4", TMUX: "/tmp/tmux-1000/side,22,1" },
      [bare.pid]: { TMUX_PANE: "%5" },
      [none.pid]: {},
      [gone.pid]: undefined,
    };
    const by: Record<string, TerminalRef | undefined> = Object.fromEntries(
      rotatableSessions(sb.env, config(), (pid) => table[pid]).map((s) => [s.sessionId, s.terminal]),
    );
    expect(by.orca).toStrictEqual({ kind: "orca", handle: "term_1" });
    expect(by.both).toStrictEqual({ kind: "tmux", pane: "%2", socket: "/tmp/tmux-1000/default", session: "$0" });
    expect(by.tmux).toStrictEqual({ kind: "tmux", pane: "%4", socket: "/tmp/tmux-1000/side", session: "$1" });
    expect(by.bare).toStrictEqual({ kind: "tmux", pane: "%5" });
    expect(by.none).toBeUndefined();
    expect(by.gone).toBeUndefined();
  });

  it("takes firstCwd from the transcript, else from the session cwd", () => {
    const line = (cwd: string) => `${JSON.stringify({ type: "user", cwd })}\n`;
    sb.write(".claude-work/projects/-w-acme/s1.jsonl", `{"type":"summary"}\n${line("/w/acme")}${line("/w/acme/sub")}`);
    // The system profile has no folder of its own: its transcripts live in the hub.
    sb.write(".claude/projects/-w-base/s2.jsonl", line("/w/base"));
    live("s1", { profile: "work", cwd: "/w/acme/sub" });
    live("s2", { cwd: "/w/base/deep" });
    live("s3", { profile: "work", cwd: "/w/other" }); // no transcript anywhere
    const by = Object.fromEntries(
      rotatableSessions(sb.env, config('system = "personal"'), () => undefined).map((s) => [s.sessionId, s.firstCwd]),
    );
    expect(by).toEqual({ s1: "/w/acme", s2: "/w/base", s3: "/w/other" });
  });
});

describe("transcriptCwd", () => {
  it("finds the first folder past a long run of other lines and in a last line with no newline", () => {
    const filler = `${JSON.stringify({ type: "assistant", text: "x".repeat(1000) })}\n`;
    const long = sb.write("long.jsonl", `${filler.repeat(200)}{"cwd":"/w/late"}\n{"cwd":"/w/later"}\n`);
    expect(transcriptCwd(long)).toBe("/w/late");
    const bare = sb.write("bare.jsonl", `${filler.repeat(70)}{"cwd":"/w/last"}`);
    expect(transcriptCwd(bare)).toBe("/w/last");
    expect(transcriptCwd(sb.write("none.jsonl", `${filler}{"cwd":""}\n`))).toBeUndefined();
  });
});

describe("process environment", () => {
  it("reads only the terminal variables from a /proc environ buffer", () => {
    const buf = "HOME=/home/me\0ORCA_TERMINAL_HANDLE=term_7\0TMUX_PANE=%3\0TMUX=/tmp/tmux-1000/a=b,9,0\0PATH=/bin\0";
    expect(parseEnviron(buf)).toEqual({
      ORCA_TERMINAL_HANDLE: "term_7",
      TMUX_PANE: "%3",
      TMUX: "/tmp/tmux-1000/a=b,9,0",
    });
    expect(parseEnviron("")).toEqual({});
  });

  it("reads only the terminal variables from the environment that ps prints after the command", () => {
    const line =
      "claude --resume s1 --tmux=x HOME=/Users/me TMUX_PANE=%8 ORCA_TERMINAL_HANDLE=term_9 TMUX=/private/tmp/tmux-501/default,5,0 SHELL=/bin/zsh\n";
    expect(parsePsEnv(line)).toEqual({
      ORCA_TERMINAL_HANDLE: "term_9",
      TMUX_PANE: "%8",
      TMUX: "/private/tmp/tmux-501/default,5,0",
    });
    expect(parsePsEnv("claude\n")).toEqual({});
    expect(parsePsEnv("\n")).toBeUndefined(); // ps printed nothing: the process is gone
  });

  it("gives undefined for a process it cannot read", () => {
    expect(processEnv(2 ** 31 - 2, "linux")).toBeUndefined();
    expect(processEnv(0, "darwin")).toBeUndefined();
    expect(processEnv(process.pid, "win32")).toBeUndefined();
  });
});
