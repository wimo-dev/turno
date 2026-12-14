import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, UsageError } from "../src/cli/io.js";
import { type RotateCliDeps, rotateCommand, tick } from "../src/cli/commands/rotate.js";
import { paths } from "../src/core/paths.js";
import type { Usage } from "../src/core/rotate/decide.js";
import type { TerminalRef } from "../src/core/rotate/sessions.js";
import {
  type Claim,
  appendLog,
  markReady,
  readClaim,
  readLog,
  readSamples,
  writeClaim,
} from "../src/core/rotate/state.js";
import type { LiveSession } from "../src/core/sessions.js";
import { fakeIo } from "./helpers/cli.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

/** The fake clock starts here, in epoch milliseconds. */
const T0 = 1_800_000_000_000;
const T0S = T0 / 1000;
/** A process start as Claude Code writes it in a session file (`procStart`), in UTC. */
const procStart = (ms: number) =>
  new Date(ms).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (.+) GMT$/, "$1 $3 $2 $5 $4");
/** When the sessions of the fake host started. */
const START_MS = T0 - 3_600_000;
const PROC_START = procStart(START_MS);

const ROTATE = `[rotate]
exclude = ["side"]
pause_prompt = "pause for {target}"
resume_prompt = "resume from {source}"
`;

function writeConfig(body: string): void {
  sb.write(relative(sb.home, paths(sb.env).configFile), body);
}

const usageOf = (profile: string, five: number, week = 10): Usage => ({
  profile,
  fiveHour: { used: five, resetsAt: T0S + 2 * 3600 },
  week: { used: week, resetsAt: T0S + 3 * 86_400 },
  updatedAt: T0S - 60,
  loggedIn: true,
  exhaustedUntil: null,
});

interface Proc {
  sessionId: string;
  profile: string;
  start: number;
  status: string;
  terminal: TerminalRef | undefined;
  procStart: string;
}

interface Host {
  deps: RotateCliDeps;
  /** What was typed, in order, with the session whose terminal got it. */
  typed: { to: string; text: string }[];
  procs: Map<number, Proc>;
}

/**
 * A host in memory: a clock that moves only when rotate sleeps, live sessions as a process table, and a
 * terminal per session that records what is typed. A session says ready when it reads its pause prompt,
 * ends on `/exit`, and the launch line starts the conversation under the target.
 */
function host(sessions: { id: string; profile: string; terminal?: TerminalRef | null }[], usage: Usage[]): Host {
  let t = T0;
  let next = 5000;
  const typed: Host["typed"] = [];
  const procs = new Map<number, Proc>();
  for (const s of sessions)
    procs.set(next++, {
      sessionId: s.id,
      profile: s.profile,
      start: START_MS,
      status: "idle",
      terminal: s.terminal === null ? undefined : (s.terminal ?? { kind: "tmux", pane: `%${s.id}` }),
      procStart: PROC_START,
    });
  const owner = (ref: TerminalRef) =>
    [...procs.entries()].find(([, p]) => p.terminal && JSON.stringify(p.terminal) === JSON.stringify(ref));
  const live = (): LiveSession[] =>
    [...procs.entries()].map(([pid, p]) => ({
      pid,
      sessionId: p.sessionId,
      name: p.sessionId,
      status: p.status,
      cwd: "/home/me/repo",
      entrypoint: "cli",
      kind: "interactive",
      procStart: p.procStart,
      profile: p.profile,
      source: "record",
    }));
  const deps: RotateCliDeps = {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    wait: async () => {},
    sessions: () =>
      live().map((s) => ({
        sessionId: s.sessionId,
        pid: s.pid,
        profile: s.profile!,
        cwd: s.cwd,
        firstCwd: s.cwd,
        status: s.status,
        name: s.name,
        procStart: s.procStart!,
        terminal: procs.get(s.pid)!.terminal,
      })),
    live,
    usage: async () => usage,
    driver: (ref) =>
      ref && {
        async send(r, text) {
          const found = owner(r);
          typed.push({ to: found?.[1].sessionId ?? "?", text });
          if (!found) return;
          const [pid, p] = found;
          if (text.startsWith("pause for")) markReady(sb.env, p.sessionId);
          else if (text === "/exit") procs.delete(pid);
        },
        async alive() {
          return true;
        },
        async create() {
          throw new Error("not in this host");
        },
      },
    alive: (pid) => procs.has(pid),
    startOf: (pid) => procs.get(pid)?.start,
    signal: (pid) => {
      procs.delete(pid);
    },
  };
  // The launch line starts the conversation under its target, in the same terminal.
  const send = deps.driver;
  deps.driver = (ref, setting, env) => {
    const d = send(ref, setting, env);
    if (!d) return d;
    return {
      ...d,
      async send(r, text, opts) {
        await d.send(r, text, opts);
        const m = / --resume (\S+) /.exec(text);
        const target = / turno (\S+) --resume/.exec(text)?.[1];
        if (m?.[1] && target)
          procs.set(next++, {
            sessionId: m[1],
            profile: target,
            start: t,
            status: "busy",
            terminal: r,
            procStart: procStart(t),
          });
      },
    };
  };
  return { deps, typed, procs };
}

/** Run a rotate subcommand; the exit code, as main would return it. */
async function run(h: Host, ...args: string[]): Promise<{ code: number; io: ReturnType<typeof fakeIo> }> {
  const io = fakeIo(sb.env);
  try {
    return { code: await rotateCommand(h.deps).run(args, io), io };
  } catch (err) {
    if (err instanceof UsageError) return { code: 2, io };
    if (err instanceof CliError) return { code: err.code, io };
    throw err;
  }
}

const rotateDir = () => join(paths(sb.env).state, "rotate");
const events = (name: string) => readLog(sb.env).filter((e) => e.event === name);

describe("turno rotate watch", () => {
  it("does nothing without a [rotate] table and says rotate is off", async () => {
    writeConfig("");
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    const { code, io } = await run(h, "watch", "--once");
    expect(code).toBe(0);
    expect(io.lines.join("\n")).toContain("rotate is off");
    expect(h.typed).toEqual([]);
    expect(existsSync(rotateDir())).toBe(false);
  });

  it("claims a session over the threshold, types the pause prompt and moves it", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    expect((await run(h, "watch", "--once")).code).toBe(0);
    expect(h.typed[0]).toEqual({ to: "s-1", text: "pause for personal" });
    expect(readClaim(sb.env, "s-1")).toMatchObject({ source: "work", target: "personal", state: "done" });
    expect([...h.procs.values()].map((p) => [p.sessionId, p.profile])).toEqual([["s-1", "personal"]]);
  });

  it("does nothing on the next tick once paused", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    expect((await run(h, "pause")).code).toBe(0);
    await run(h, "watch", "--once");
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toBeUndefined();
    expect(readSamples(sb.env)).toEqual([]);
    expect((await run(h, "resume")).code).toBe(0);
    await run(h, "watch", "--once");
    expect(h.typed[0]?.text).toBe("pause for personal");
  });

  it("types every pause prompt of a tick before the first relaunch", async () => {
    writeConfig(ROTATE);
    const h = host(
      [
        { id: "s-1", profile: "work" },
        { id: "s-2", profile: "work" },
      ],
      [usageOf("work", 97), usageOf("personal", 10), usageOf("extra", 20)],
    );
    await run(h, "watch", "--once");
    const texts = h.typed.map((x) => x.text);
    const lastPause = Math.max(...texts.map((x, i) => (x.startsWith("pause for") ? i : -1)));
    const firstLaunch = texts.findIndex((x) => x.startsWith("cd "));
    expect(texts.filter((x) => x.startsWith("pause for"))).toHaveLength(2);
    expect(lastPause).toBeLessThan(firstLaunch);
    // One relaunch at a time, each to the target with the most room after the previous one.
    expect([readClaim(sb.env, "s-1"), readClaim(sb.env, "s-2")]).toEqual([
      expect.objectContaining({ target: "personal", state: "done" }),
      expect.objectContaining({ target: "extra", state: "done" }),
    ]);
  });

  it("counts the rotations of the last hour in log.jsonl against a target", async () => {
    writeConfig(ROTATE);
    for (const id of ["a", "b", "c"])
      appendLog(sb.env, { at: T0S - 600, sessionId: id, event: "claimed", source: "work", target: "personal" });
    const h = host(
      [{ id: "s-1", profile: "work" }],
      [usageOf("work", 97), usageOf("personal", 10), usageOf("extra", 20)],
    );
    await run(h, "watch", "--once");
    // personal: 60 points of room less 30 handed out; extra: 50.
    expect(readClaim(sb.env, "s-1")?.target).toBe("extra");
  });

  it("never types into a session whose pid now belongs to another process", async () => {
    writeConfig(`${ROTATE}ready_timeout = "2m"\n`);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    for (const p of h.procs.values()) p.start = START_MS + 3_600_000;
    await run(h, "watch", "--once");
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toMatchObject({ state: "failed" });
  });

  it("logs a session with no terminal driver once, not every tick", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work", terminal: null }], [usageOf("work", 97), usageOf("personal", 10)]);
    const memory = { decisions: new Map<string, string>() };
    const io = fakeIo(sb.env);
    await tick(io, h.deps, memory);
    await tick(io, h.deps, memory);
    expect(events("decision")).toEqual([
      expect.objectContaining({ sessionId: "s-1", kind: "skip", reason: "no terminal driver" }),
    ]);
    expect(readClaim(sb.env, "s-1")).toBeUndefined();
  });

  it("keeps one sample per snapshot, for the last hour", async () => {
    writeConfig(ROTATE);
    sb.write(
      relative(sb.home, join(rotateDir(), "samples.json")),
      JSON.stringify({
        version: 1,
        samples: [
          { profile: "work", at: T0S - 2 * 3600, fiveHour: 5, week: 1 },
          { profile: "work", at: T0S - 1200, fiveHour: 80, week: 9 },
        ],
      }),
    );
    const h = host([], [usageOf("work", 90), usageOf("personal", 10)]);
    const memory = { decisions: new Map<string, string>() };
    await tick(fakeIo(sb.env), h.deps, memory);
    await tick(fakeIo(sb.env), h.deps, memory);
    expect(readSamples(sb.env)).toEqual([
      { profile: "work", at: T0S - 1200, fiveHour: 80, week: 9 },
      { profile: "work", at: T0S - 60, fiveHour: 90, week: 10 },
      { profile: "personal", at: T0S - 60, fiveHour: 10, week: 10 },
    ]);
  });
});

describe("stale and failed claims", () => {
  const claim = (state: Claim["state"], ageMin: number): Claim => ({
    version: 1,
    sessionId: "s-1",
    source: "work",
    target: "personal",
    state,
    startedAt: T0S - ageMin * 60,
    updatedAt: T0S - ageMin * 60,
  });

  it("marks a claim past the threshold stale once, lists it, and clear removes it with its markers", async () => {
    writeConfig(ROTATE);
    writeClaim(sb.env, claim("instructed", 31));
    writeFileSync(join(rotateDir(), "s-1.json.stale-1700000000"), "{}");
    const h = host([], [usageOf("work", 10)]);
    const memory = { decisions: new Map<string, string>() };
    await tick(fakeIo(sb.env), h.deps, memory);
    await tick(fakeIo(sb.env), h.deps, memory);
    expect(readClaim(sb.env, "s-1")?.state).toBe("stale");
    expect(events("stale")).toHaveLength(1);

    const { io } = await run(h, "status", "--json");
    const shown = JSON.parse(io.lines.join("\n")) as { claims: Record<string, unknown>[] };
    expect(shown.claims).toEqual([
      expect.objectContaining({
        sessionId: "s-1",
        state: "stale",
        stale: true,
        markers: ["s-1.json.stale-1700000000"],
      }),
    ]);

    expect((await run(h, "clear", "s-1")).code).toBe(0);
    expect(readdirSync(rotateDir()).filter((f) => f.startsWith("s-1"))).toEqual([]);
    expect(events("cleared")).toEqual([expect.objectContaining({ sessionId: "s-1", oldState: "stale" })]);
  });

  it("refuses to clear a claim a rotation is moving", async () => {
    writeConfig(ROTATE);
    writeClaim(sb.env, claim("instructed", 2));
    const h = host([], []);
    expect((await run(h, "clear", "s-1")).code).toBe(2);
    expect(readClaim(sb.env, "s-1")?.state).toBe("instructed");
  });
});

describe("turno rotate status, now and ready", () => {
  it("status --json has exactly the documented keys", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 40)]);
    const { code, io } = await run(h, "status", "--json");
    expect(code).toBe(0);
    const value = JSON.parse(io.lines.join("\n")) as { sessions: Record<string, unknown>[] };
    expect(Object.keys(value).sort()).toEqual(
      ["claims", "enabled", "last", "paused", "schemaVersion", "sessions", "usage"].sort(),
    );
    expect(Object.keys(value.sessions[0]!).sort()).toEqual(
      ["name", "percent", "profile", "sessionId", "status", "terminal"].sort(),
    );
    expect(value.sessions[0]).toMatchObject({ sessionId: "s-1", profile: "work", percent: 40 });
  });

  it("now refuses an excluded target", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 50), usageOf("side", 0)]);
    expect((await run(h, "now", "s-1", "--to", "side")).code).toBe(2);
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toBeUndefined();
  });

  it("ready exits 2 without a session id or without a claim", async () => {
    const h = host([], []);
    expect((await run(h, "ready")).code).toBe(2);
    sb.env.CLAUDE_CODE_SESSION_ID = "s-1";
    expect((await run(h, "ready")).code).toBe(2);
  });
});
