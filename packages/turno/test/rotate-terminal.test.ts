import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TerminalRef } from "../src/core/rotate/sessions.js";
import { driverFor, orcaExecutable, tmuxExecutable } from "../src/core/rotate/terminal.js";
import { fakeCommand } from "./helpers/cli.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Appends one line per call to `$HOME/<log>.argv`: every argument followed by a unit separator. */
const record = (log: string) => `{ for a in "$@"; do printf '%s\\037' "$a"; done; echo; } >> "$HOME/${log}.argv"`;

/** Orca: `$2` is the subcommand (`terminal <sub> ...`); FAKE_FAIL makes send and show fail like a stale handle. */
const FAKE_ORCA = `${record("orca")}
case "$2" in
  create) echo '{"id":"1","ok":true,"result":{"terminal":{"handle":"term_new"}}}' ;;
  *) if [ -n "$FAKE_FAIL" ]; then echo '{"ok":false,"error":{"code":"terminal_handle_stale"}}'; exit 1; fi
     echo '{"ok":true,"result":{}}' ;;
esac`;

/**
 * tmux: new-window and new-session print the new pane; FAKE_FAIL makes the other calls fail like a pane that is
 * gone, and FAKE_NO_SESSION makes has-session fail like a session that is gone too.
 */
const FAKE_TMUX = `${record("tmux")}
case "$*" in
  *new-window*) echo '%9' ;;
  *new-session*) echo '%11' ;;
  *has-session*) if [ -n "$FAKE_NO_SESSION" ]; then echo "can't find session" >&2; exit 1; fi ;;
  *) if [ -n "$FAKE_FAIL" ]; then echo "can't find pane" >&2; exit 1; fi
     echo '%3' ;;
esac`;

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

/** What a fake recorded, one array of arguments per call. */
function calls(log: string): string[][] {
  const file = join(sb.home, `${log}.argv`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\x1f").slice(0, -1));
}

const orcaRef: TerminalRef = { kind: "orca", handle: "term_1" };
const tmuxRef: TerminalRef = { kind: "tmux", pane: "%3", socket: "/tmp/tmux-1000/default" };

function orca() {
  sb.env.TURNO_ORCA = fakeCommand(sb, "orca-fake", FAKE_ORCA);
  const d = driverFor(orcaRef, "auto", sb.env);
  if (!d) throw new Error("no orca driver");
  return d;
}

function tmux(ref: TerminalRef = tmuxRef) {
  sb.env.TURNO_TMUX = fakeCommand(sb, "tmux-fake", FAKE_TMUX);
  const d = driverFor(ref, "auto", sb.env);
  if (!d) throw new Error("no tmux driver");
  return d;
}

describe("Orca driver", () => {
  it("types the text and Enter, waits for the turn to start, and sends the text literally on one line", async () => {
    await orca().send(orcaRef, "say \"hi\" and 'bye'\nnow $HOME `id`\r\n\r\nend");
    expect(calls("orca")).toEqual([
      [
        "terminal",
        "send",
        "--terminal",
        "term_1",
        "--text",
        "say \"hi\" and 'bye' now $HOME `id` end",
        "--enter",
        "--wait-submit",
        "10",
        "--json",
      ],
    ]);
  });

  it("does not wait for a turn when told not to: /exit and a shell line start none", async () => {
    await orca().send(orcaRef, "/exit", { waitSubmit: false });
    expect(calls("orca")).toEqual([
      ["terminal", "send", "--terminal", "term_1", "--text", "/exit", "--enter", "--json"],
    ]);
  });

  it("asks the terminal whether it exists", async () => {
    const d = orca();
    expect(await d.alive(orcaRef)).toBe(true);
    sb.env.FAKE_FAIL = "1";
    expect(await d.alive(orcaRef)).toBe(false);
    expect(calls("orca")[0]).toEqual(["terminal", "show", "--terminal", "term_1", "--json"]);
  });

  it("creates a terminal that stays open in the folder and returns its handle", async () => {
    const ref = await orca().create("/home/me/proj", "api work", "turno work --resume abc");
    expect(ref).toEqual({ kind: "orca", handle: "term_new" });
    expect(calls("orca")).toEqual([
      [
        "terminal",
        "create",
        "--worktree",
        "path:/home/me/proj",
        "--title",
        "api work",
        "--command",
        "turno work --resume abc",
        "--keep-open",
        "--json",
      ],
    ]);
  });
});

describe("tmux driver", () => {
  it("types the text literally on one line, then Enter, on the ref's socket", async () => {
    await tmux().send(tmuxRef, "say \"hi\" and 'bye'\nnow $HOME `id`");
    expect(calls("tmux")).toEqual([
      ["-S", "/tmp/tmux-1000/default", "send-keys", "-t", "%3", "-l", "--", "say \"hi\" and 'bye' now $HOME `id`"],
      ["-S", "/tmp/tmux-1000/default", "send-keys", "-t", "%3", "Enter"],
    ]);
  });

  it("asks the pane whether it exists", async () => {
    const d = tmux();
    expect(await d.alive(tmuxRef)).toBe(true);
    sb.env.FAKE_FAIL = "1";
    expect(await d.alive(tmuxRef)).toBe(false);
    expect(calls("tmux")[0]).toEqual([
      "-S",
      "/tmp/tmux-1000/default",
      "display-message",
      "-p",
      "-t",
      "%3",
      "#{pane_id}",
    ]);
  });

  it("opens a window after the old pane, without switching to it, and returns its pane", async () => {
    const ref = await tmux().create("/home/me/proj", "api work", "turno work --resume abc", "3f2a91c4-7b1e");
    expect(ref).toEqual({ kind: "tmux", pane: "%9", socket: "/tmp/tmux-1000/default" });
    expect(calls("tmux")).toEqual([
      ["-S", "/tmp/tmux-1000/default", "display-message", "-p", "-t", "%3", "#{pane_id}"],
      [
        "-S",
        "/tmp/tmux-1000/default",
        "new-window",
        "-d",
        "-a",
        "-t",
        "%3",
        "-c",
        "/home/me/proj",
        "-n",
        "api work",
        "-P",
        "-F",
        "#{pane_id}",
        "turno work --resume abc",
      ],
    ]);
  });

  it("opens the window in the old pane's session when the pane is gone", async () => {
    const withSession: TerminalRef = { ...tmuxRef, session: "$3" };
    sb.env.FAKE_FAIL = "1";
    const ref = await tmux(withSession).create("/home/me/proj", "api work", "turno work --resume abc", "3f2a91c4-7b1e");
    expect(ref).toEqual({ kind: "tmux", pane: "%9", socket: "/tmp/tmux-1000/default" });
    expect(calls("tmux")).toEqual([
      ["-S", "/tmp/tmux-1000/default", "display-message", "-p", "-t", "%3", "#{pane_id}"],
      ["-S", "/tmp/tmux-1000/default", "has-session", "-t", "$3"],
      [
        "-S",
        "/tmp/tmux-1000/default",
        "new-window",
        "-d",
        "-t",
        "$3:",
        "-c",
        "/home/me/proj",
        "-n",
        "api work",
        "-P",
        "-F",
        "#{pane_id}",
        "turno work --resume abc",
      ],
    ]);
  });

  it.each([
    ["the ref has no session id", tmuxRef, "", ["display-message"]],
    ["that session is gone too", { ...tmuxRef, session: "$3" }, "1", ["display-message", "has-session"]],
  ] as const)("starts a session of its own when the pane is gone and %s", async (_why, ref, noSession, before) => {
    sb.env.FAKE_FAIL = "1";
    sb.env.FAKE_NO_SESSION = noSession;
    const made = await tmux(ref).create("/home/me/proj", "api work", "turno work --resume abc", "3f2a91c4-7b1e");
    expect(made).toEqual({ kind: "tmux", pane: "%11", socket: "/tmp/tmux-1000/default" });
    const argv = calls("tmux");
    expect(argv.map((a) => a[2])).toEqual([...before, "new-session"]);
    expect(argv.at(-1)).toEqual([
      "-S",
      "/tmp/tmux-1000/default",
      "new-session",
      "-d",
      "-s",
      "turno-rotate-3f2a91c4",
      "-c",
      "/home/me/proj",
      "-n",
      "api work",
      "-P",
      "-F",
      "#{pane_id}",
      "turno work --resume abc",
    ]);
  });

  it("uses tmux's default socket for a ref without one", async () => {
    const bare: TerminalRef = { kind: "tmux", pane: "%3" };
    const d = tmux(bare);
    await d.send(bare, "hello");
    await d.alive(bare);
    const created = await d.create("/home/me/proj", "t", "c");
    expect(created).toEqual({ kind: "tmux", pane: "%9" });
    expect(calls("tmux").every((argv) => !argv.includes("-S"))).toBe(true);
  });
});

describe("failures", () => {
  it.each([
    ["orca", () => orca(), orcaRef],
    ["tmux", () => tmux(), tmuxRef],
  ] as const)("%s: send rejects when the terminal refuses the text", async (_name, driver, ref) => {
    const d = driver();
    sb.env.FAKE_FAIL = "1";
    await expect(d.send(ref, "hello")).rejects.toThrow(/send/);
  });

  it("alive rejects, rather than answering false, when the program cannot run", async () => {
    sb.env.TURNO_ORCA = join(sb.home, "no-orca");
    await expect(driverFor(orcaRef, "auto", sb.env)?.alive(orcaRef)).rejects.toThrow(/no-orca/);
  });

  it("create rejects when Orca answers without a handle", async () => {
    sb.env.TURNO_ORCA = fakeCommand(sb, "orca-fake", `echo '{"ok":true,"result":{}}'`);
    const d = driverFor(orcaRef, "auto", sb.env);
    await expect(d?.create("/home/me/proj", "t", "c")).rejects.toThrow(/handle/);
  });
});

describe("executables", () => {
  it("Orca: TURNO_ORCA, then ORCA_CLI_COMMAND, then orca-ide on Linux, orca elsewhere", () => {
    expect(orcaExecutable({ TURNO_ORCA: "/x/a", ORCA_CLI_COMMAND: "/x/b" }, "linux")).toBe("/x/a");
    expect(orcaExecutable({ ORCA_CLI_COMMAND: "/x/b" }, "linux")).toBe("/x/b");
    expect(orcaExecutable({}, "linux")).toBe("orca-ide");
    expect(orcaExecutable({}, "darwin")).toBe("orca");
  });

  it("tmux: TURNO_TMUX, then tmux", () => {
    expect(tmuxExecutable({ TURNO_TMUX: "/x/t" })).toBe("/x/t");
    expect(tmuxExecutable({})).toBe("tmux");
  });

  it("on Linux runs orca-ide and never the bare orca, which may be a screen reader", async () => {
    fakeCommand(sb, "orca", record("orca"));
    fakeCommand(sb, "orca-ide", record("orca-ide"));
    await driverFor(orcaRef, "auto", sb.env, "linux")?.alive(orcaRef);
    expect(calls("orca-ide")).toHaveLength(1);
    expect(calls("orca")).toEqual([]);
  });

  it("on other platforms runs orca", async () => {
    fakeCommand(sb, "orca", record("orca"));
    fakeCommand(sb, "orca-ide", record("orca-ide"));
    await driverFor(orcaRef, "auto", sb.env, "darwin")?.alive(orcaRef);
    expect(calls("orca")).toHaveLength(1);
    expect(calls("orca-ide")).toEqual([]);
  });
});

describe("driverFor", () => {
  it("picks the driver of the ref's kind under auto", async () => {
    sb.env.TURNO_ORCA = fakeCommand(sb, "orca-fake", record("orca"));
    sb.env.TURNO_TMUX = fakeCommand(sb, "tmux-fake", record("tmux"));
    await driverFor(orcaRef, "auto", sb.env)?.alive(orcaRef);
    await driverFor(tmuxRef, "auto", sb.env)?.alive(tmuxRef);
    expect(calls("orca")).toHaveLength(1);
    expect(calls("tmux")).toHaveLength(1);
  });

  it.each([
    ["auto", orcaRef, true],
    ["auto", tmuxRef, true],
    ["orca", orcaRef, true],
    ["tmux", tmuxRef, true],
    ["tmux", orcaRef, false],
    ["orca", tmuxRef, false],
    ["auto", undefined, false],
    ["tmux", undefined, false],
  ] as const)("setting %s with %j gives a driver: %s", (setting, ref, has) => {
    expect(driverFor(ref, setting, sb.env) !== undefined).toBe(has);
  });
});
