import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mapPath, takeOnFlags } from "../src/cli/launch-on.js";
import { main } from "../src/cli/main.js";
import { quoteSh } from "../src/core/shquote.js";
import { fakeCommand, fakeIo } from "./helpers/cli.js";
import { installFakeRemote, installFakeTmux, installOlderTurno } from "./helpers/hosts.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const CONFIG = ".config/turno/config.toml";

/**
 * The terminal path hands ssh the terminal through runInherited. Here it runs the fake ssh with no
 * stdio of the test runner's, so nothing takes over the terminal, and passes on its exit status.
 */
vi.mock("../src/cli/launch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cli/launch.js")>()),
  runInherited: async (file: string, args: string[], env: NodeJS.ProcessEnv) =>
    spawnSync(file, args, { env, stdio: "ignore" }).status ?? 1,
}));

let sb: Sandbox;
/** The fake host's home, and its turno as the probe finds it. */
let remote: string;
let turno: string;
beforeEach(() => {
  sb = sandbox();
  installFakeRemote(sb);
  installFakeTmux(sb);
  sb.env.FAKE_SSH = "healthy";
  remote = join(sb.home, "remote");
  turno = join(remote, ".local/bin/turno");
  sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\n');
});
afterEach(() => sb.cleanup());

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const io = fakeIo(sb.env);
  const code = await main(args, io);
  return { code, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

/** A folder on the fake host, and the same path under the local home. */
function remoteFolder(rel: string): string {
  mkdirSync(join(remote, rel), { recursive: true });
  return join(sb.home, rel);
}

/** The words a fake program on the host wrote, one a line. */
const argvOf = (file: string): string[] => readFileSync(join(remote, file), "utf8").replace(/\n$/, "").split("\n");

/** The /bin/sh script inside a `remoteCommand` string. */
function decode(command: string): string {
  const b64 = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/.exec(command)?.[1];
  expect(b64).toBeDefined();
  return Buffer.from(b64!, "base64").toString("utf8");
}

describe("takeOnFlags", () => {
  it("takes turno's own flags before -- and leaves the rest, -- included, to the agent", () => {
    expect(takeOnFlags(["--on", "dev", "--cwd", "a b", "-x", "--", "--on", "y"])).toEqual({
      on: "dev",
      cwd: "a b",
      rest: ["-x", "--", "--on", "y"],
      noGateway: false,
    });
    expect(takeOnFlags(["--on=dev", "--no-gateway", "--via=tmux", "--model", "x"])).toEqual({
      on: "dev",
      via: "tmux",
      rest: ["--model", "x"],
      noGateway: true,
    });
  });

  it("changes nothing without --on before --", () => {
    expect(takeOnFlags(["-x"])).toBeUndefined();
    expect(takeOnFlags(["--cwd", "a", "--", "--on", "dev"])).toBeUndefined();
  });
});

describe("mapPath", () => {
  it("moves a path under the local home to the host's home and keeps any other", () => {
    expect(mapPath("/Users/me/code/app", "/Users/me", "/home/me")).toBe("/home/me/code/app");
    expect(mapPath("/Users/me", "/Users/me", "/home/me")).toBe("/home/me");
    expect(mapPath("/Users/meow/x", "/Users/me", "/home/me")).toBe("/Users/meow/x");
    expect(mapPath("/opt/x", "/Users/me", "/home/me")).toBe("/opt/x");
    expect(mapPath("/Users/me/code", "/Users/me/", "/home/me/")).toBe("/home/me/code");
    expect(mapPath("/Users/me", "/Users/me/", "/home/me/")).toBe("/home/me");
  });
});

describe("turno <profile> --on <host> over tmux", () => {
  it("starts a detached session in the mapped folder without a terminal and says how to attach", async () => {
    const cwd = remoteFolder("code/it's here");
    const r = await run("work", "--on", "devbox", "--cwd", cwd, "--", "--model", "x");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const dir = join(remote, "code/it's here");
    const argv = argvOf("tmux-argv");
    expect(argv.slice(0, -1)).toEqual(["new-session", "-d", "-s", "turno-work-it-s-here", "-c", dir]);
    expect(decode(argv.at(-1)!)).toBe(`cd ${quoteSh(dir)} && exec ${quoteSh(turno)} 'work' '--' '--model' 'x'`);
    expect(argvOf("turno-argv")).toEqual(["work", "--", "--model", "x"]);
    expect(r.out).toContain("ssh -t -o RemoteCommand=none 'devbox' tmux attach -t turno-work-it-s-here");
  });

  it.each([
    [["work"], "work"],
    [["run", "work"], "work"],
    [["auto"], "auto"],
    [["run", "auto"], "auto"],
  ])("%j --on opens %s there, with auto chosen on the host", async (words, opened) => {
    const cwd = remoteFolder("code/app");
    const r = await run(...words, "--on", "devbox", "--cwd", cwd, "--no-gateway");
    expect(r.code).toBe(0);
    expect(decode(argvOf("tmux-argv").at(-1)!)).toBe(
      `cd ${quoteSh(join(remote, "code/app"))} && exec ${quoteSh(turno)} '${opened}' '--no-gateway'`,
    );
    expect(r.out).toContain(`tmux attach -t turno-${opened}-app`);
  });

  it("hands the prompt file to the agent as its first argument and leaves no copy on the host", async () => {
    const cwd = remoteFolder("code/app");
    const prompt = sb.write("p.md", 'hola "mundo" $HOME');
    const r = await run("work", "--on", "devbox", "--cwd", cwd, "--prompt-file", prompt, "--", "--model", "x");
    expect(r.code).toBe(0);
    expect(argvOf("turno-argv")).toEqual(["work", "--", 'hola "mundo" $HOME', "--model", "x"]);
    expect(readdirSync(join(remote, ".local/state/turno/prompts"))).toEqual([]);
  });

  it("puts the prompt after --, so text that starts with - is never read as an option", async () => {
    const cwd = remoteFolder("code/app");
    const prompt = sb.write("p.md", "---\ntitle: task\n---\n- fix it");
    const r = await run("work", "--on", "devbox", "--cwd", cwd, "--prompt-file", prompt, "--model", "x");
    expect(r.code).toBe(0);
    expect(readFileSync(join(remote, "turno-argv"), "utf8")).toBe(
      "work\n--model\nx\n--\n---\ntitle: task\n---\n- fix it\n",
    );
  });

  it("leaves a session that already runs as it is without a terminal, and prints how to attach", async () => {
    const cwd = remoteFolder("code/app");
    expect((await run("work", "--on", "devbox", "--cwd", cwd)).code).toBe(0);
    const first = readFileSync(join(remote, "turno-argv"), "utf8");
    sb.write("remote/turno-argv", "");
    const r = await run("work", "--on", "devbox", "--cwd", cwd);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("turno-work-app already runs on devbox");
    expect(r.out).toContain("ssh -t -o RemoteCommand=none 'devbox' tmux attach -t turno-work-app");
    expect(readdirSync(join(remote, "tmux-sessions"))).toEqual(["turno-work-app"]);
    expect(first).not.toBe("");
    expect(readFileSync(join(remote, "turno-argv"), "utf8")).toBe("");
  });

  it("passes TURNO_SAFE=1 on as --no-gateway", async () => {
    sb.env.TURNO_SAFE = "1";
    expect((await run("work", "--on", "devbox", "--cwd", remoteFolder("code/app"))).code).toBe(0);
    expect(argvOf("turno-argv")).toEqual(["work", "--no-gateway"]);
  });

  it("keeps --agent first for turno auto on the host, before the prompt", async () => {
    const cwd = remoteFolder("code/app");
    const prompt = sb.write("p.md", "hola");
    const r = await run("auto", "--on", "devbox", "--cwd", cwd, "--prompt-file", prompt, "--agent", "codex", "-m", "x");
    expect(r.code).toBe(0);
    expect(argvOf("turno-argv")).toEqual(["auto", "--agent", "codex", "-m", "x", "--", "hola"]);
  });

  it("refuses a name that starts with - with exit 2", async () => {
    const r = await run("work", "--on", "devbox", "--cwd", remoteFolder("code/app"), "--name", "-x");
    expect(r.code).toBe(2);
    expect(r.err).toContain('"-x"');
  });

  describe("in a terminal", () => {
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    beforeEach(() => {
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    });
    afterEach(() => {
      if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });

    it("attaches over ssh with a forced terminal and stdin, running tmux new-session -A in the mapped folder", async () => {
      const cwd = remoteFolder("code/app");
      const io = { ...fakeIo(sb.env), isTty: true };
      const code = await main(["work", "--on", "devbox", "--cwd", cwd], io);
      expect(io.errors.join("\n")).toBe("");
      expect(code).toBe(0);
      const argv = readFileSync(join(sb.home, "ssh-argv"), "utf8").trimEnd().split("\n");
      expect(argv).toContain("RequestTTY=force");
      expect(argv).toContain("RemoteCommand=none");
      expect(argv).not.toContain("ClearAllForwardings=yes");
      expect(argv).not.toContain("-n");
      expect(argv.slice(-3, -1)).toEqual(["--", "devbox"]);
      const dir = join(remote, "code/app");
      const head = `exec tmux new-session -A -s 'turno-work-app' -c ${quoteSh(dir)} '`;
      expect(decode(argv.at(-1)!).slice(0, head.length)).toBe(head);
      expect(argvOf("tmux-argv").slice(0, 6)).toEqual(["new-session", "-A", "-s", "turno-work-app", "-c", dir]);
      expect(argvOf("turno-argv")).toEqual(["work"]);
    });
  });

  it("refuses a prompt for a tmux session that already runs, which would never get it", async () => {
    const cwd = remoteFolder("code/app");
    sb.write("remote/tmux-sessions/turno-work-app", "");
    const r = await run("work", "--on", "devbox", "--cwd", cwd, "--prompt-file", sb.write("p.md", "hola"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("tmux attach -t turno-work-app");
    expect(existsSync(join(remote, ".local/state/turno/prompts"))).toBe(false);
  });
});

describe("turno <profile> --on <host> in Orca", () => {
  /** A local Orca that knows the given folder workspaces of devbox and records `terminal create`. */
  function fakeOrca(folders: Record<string, string>): void {
    sb.write(CONFIG, '[hosts.devbox]\nssh = "devbox"\norca = "devbox"\n');
    const rows = Object.entries(folders).map(([rel, id]) => ({
      kind: "folder",
      path: rel ? join(remote, rel) : remote,
      address: {
        environment: "devbox",
        worktree: `folder:${id}`,
        line: `--environment devbox --worktree folder:${id}`,
      },
    }));
    sb.write("orca-ps.json", JSON.stringify({ id: "req-1", ok: true, result: { worktrees: rows, truncated: false } }));
    sb.env.ORCA_CLI_COMMAND = fakeCommand(
      sb,
      "orca-fake",
      `case "$1" in
  --version) echo 1.5.0 ;;
  worktree) [ "$*" = "worktree ps --environment devbox --json" ] || exit 2; cat "$HOME/orca-ps.json" ;;
  terminal) printf '%s\\n' "$@" > "$HOME/orca-argv"; echo '{"ok":true}' ;;
  *) exit 2 ;;
esac`,
    );
  }

  it("opens a terminal in the innermost workspace that holds the folder, cd'ing into it first", async () => {
    fakeOrca({ "": "home-1", code: "code-1", "code/application": "application-1" });
    const cwd = remoteFolder("code/app");
    const r = await run("work", "--on", "devbox", "--cwd", cwd);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const argv = readFileSync(join(sb.home, "orca-argv"), "utf8").replace(/\n$/, "").split("\n");
    const value = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(argv.slice(0, 2)).toEqual(["terminal", "create"]);
    expect(value("--environment")).toBe("devbox");
    expect(value("--worktree")).toBe("folder:code-1");
    const cd = `cd ${quoteSh(join(remote, "code/app"))} && `;
    expect(decode(value("--command")!).slice(0, cd.length)).toBe(cd);
    expect(r.out).toContain("opened work on devbox in Orca (app)");
  });

  it("names the command when its answer has another shape", async () => {
    fakeOrca({ code: "code-1" });
    sb.write("orca-ps.json", JSON.stringify({ id: "req-1", ok: true, result: { rows: [] } }));
    const r = await run("work", "--on", "devbox", "--cwd", remoteFolder("code/app"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("worktree ps --environment devbox --json");
  });

  it("names the folder workspace to add, or tmux, when no workspace holds the folder", async () => {
    fakeOrca({ code: "code-1" });
    const cwd = remoteFolder("other");
    const r = await run("work", "--on", "devbox", "--cwd", cwd);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`repo add --environment 'devbox' --kind folder --path ${quoteSh(join(remote, "other"))}`);
    expect(r.err).toContain("--via tmux");
  });
});

describe("turno <profile> --on <host> refuses", () => {
  it("an authorization step with exit 7, never the link", async () => {
    sb.env.FAKE_SSH = "auth";
    const r = await run("work", "--on", "devbox", "--cwd", remoteFolder("code/app"));
    expect(r.code).toBe(7);
    expect(r.err).toContain("turno host doctor devbox --open");
    expect(`${r.out}\n${r.err}`).not.toMatch(/https?:/);
  });

  it("a host key it does not know with exit 6", async () => {
    sb.env.FAKE_SSH = "key";
    expect((await run("work", "--on", "devbox", "--cwd", remoteFolder("code/app"))).code).toBe(6);
  });

  it("a profile the host lacks with exit 2, naming the host's profiles", async () => {
    const r = await run("nope", "--on", "devbox", "--cwd", remoteFolder("code/app"));
    expect(r.code).toBe(2);
    expect(r.err).toContain("its profiles: personal, work");
  });

  it("no profile only when the host's profiles could be read: an older turno is asked plainly, and an unreadable list is left to the host", async () => {
    const cwd = remoteFolder("code/app");
    installOlderTurno(sb);
    const nope = await run("nope", "--on", "devbox", "--cwd", cwd);
    expect(nope.code).toBe(2);
    expect(nope.err).toContain("its profiles: personal, work");
    expect((await run("work", "--on", "devbox", "--cwd", cwd)).code).toBe(0);
    installOlderTurno(sb, { noList: true });
    expect((await run("work", "--on", "devbox", "--cwd", cwd, "--name", "other")).code).toBe(0);
    expect(argvOf("turno-argv")).toEqual(["work"]);
  });

  it("a folder the host lacks with exit 2, naming the mapped path", async () => {
    const r = await run("work", "--on", "devbox", "--cwd", join(sb.home, "code/missing"));
    expect(r.code).toBe(2);
    expect(r.err).toContain(join(remote, "code/missing"));
  });

  it.each([
    ["home", '"-x"'],
    ["home", '"/home/me\\nx"'],
    ["orca", '"-x"'],
  ])("a %s of %s in config.toml with exit 1, as a config that does not load, naming the key", async (key, value) => {
    sb.write(CONFIG, `[hosts.devbox]\nssh = "devbox"\n${key} = ${value}\n`);
    const r = await run("work", "--on", "devbox", "--cwd", remoteFolder("code/app"));
    expect(r.code).toBe(1);
    expect(r.err).toContain(`hosts.devbox.${key}`);
  });
});
