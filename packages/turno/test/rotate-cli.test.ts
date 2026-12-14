import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, UsageError } from "../src/cli/io.js";
import { type RotateCliDeps, type WatchMemory, rotateCommand, tick, watchMemory } from "../src/cli/commands/rotate.js";
import { paths } from "../src/core/paths.js";
import type { Usage } from "../src/core/rotate/decide.js";
import type { TerminalRef } from "../src/core/rotate/sessions.js";
import { markExhausted } from "../src/core/exhausted.js";
import {
  type Claim,
  LOG_MAX_BYTES,
  appendLog,
  markReady,
  readAssignments,
  readClaim,
  readLog,
  readSamples,
  recordAssignment,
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
  /** Each profile `claude auth status` was asked about, in order. */
  authCalls: string[];
  /** A new session, idle, on `profile`. */
  add(id: string, profile: string): void;
  /** Move the clock on. */
  advance(ms: number): void;
  /** What was typed, in order, with the session whose terminal got it. */
  typed: { to: string; text: string }[];
  procs: Map<number, Proc>;
}

/**
 * A host in memory: a clock that moves only when rotate sleeps, live sessions as a process table, and a
 * terminal per session that records what is typed. A session says ready when it reads its pause prompt,
 * ends on `/exit`, and the launch line starts the conversation under the target.
 */
function host(
  sessions: { id: string; profile: string; terminal?: TerminalRef | null }[],
  usage: Usage[],
  o: {
    loggedOut?: string[];
    aliveGate?: Promise<void>;
    /** The session never runs `turno rotate ready`. */
    noReady?: boolean;
    /** The terminal program does not answer whether a terminal exists. */
    aliveError?: string;
    /** Profiles that do not see the conversations' transcripts. */
    blind?: string[];
  } = {},
): Host {
  let t = T0;
  let next = 5000;
  const typed: Host["typed"] = [];
  const authCalls: string[] = [];
  const procs = new Map<number, Proc>();
  const add = (s: { id: string; profile: string; terminal?: TerminalRef | null }) =>
    procs.set(next++, {
      sessionId: s.id,
      profile: s.profile,
      start: START_MS,
      status: "idle",
      terminal: s.terminal === null ? undefined : (s.terminal ?? { kind: "tmux", pane: `%${s.id}` }),
      procStart: PROC_START,
    });
  for (const s of sessions) add(s);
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
    snapshots: async () => usage.map(({ loggedIn: _, ...snap }) => snap),
    loggedIn: async (profile) => {
      authCalls.push(profile);
      return !o.loggedOut?.includes(profile);
    },
    canResume: (_env, _config, _id, profile) => !o.blind?.includes(profile),
    driver: (ref) =>
      ref && {
        async send(r, text) {
          const found = owner(r);
          typed.push({ to: found?.[1].sessionId ?? "?", text });
          if (!found) return;
          const [pid, p] = found;
          if (text.startsWith("pause for") && !o.noReady) markReady(sb.env, p.sessionId);
          else if (text === "/exit") procs.delete(pid);
        },
        async alive() {
          await o.aliveGate;
          if (o.aliveError) throw new Error(o.aliveError);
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
  return {
    deps,
    typed,
    procs,
    authCalls,
    add: (id, profile) => add({ id, profile }),
    advance: (ms) => {
      t += ms;
    },
  };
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
const events = (name: string) => readLog(sb.env, 10_000).filter((e) => e.event === name);

/** One tick, to its end: the pause prompts, then the relaunches queued so far. */
async function fullTick(h: Host, memory: WatchMemory): Promise<void> {
  const done = await tick(fakeIo(sb.env), h.deps, memory);
  await done?.instructed;
  await memory.queue.drained();
}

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
    expect(readAssignments(sb.env, T0S)).toEqual([{ sessionId: "s-1", source: "work", target: "personal", at: T0S }]);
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
      [usageOf("work", 97), usageOf("personal", 10), usageOf("side", 20)],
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
      expect.objectContaining({ target: "side", state: "done" }),
    ]);
  });

  it("keeps deciding and instructing while a relaunch is still running", async () => {
    writeConfig(ROTATE);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = host(
      [{ id: "s-1", profile: "work" }],
      [usageOf("work", 97), usageOf("personal", 10), usageOf("side", 20)],
      { aliveGate: gate },
    );
    const memory = watchMemory();
    const first = await tick(fakeIo(sb.env), h.deps, memory);
    await first?.instructed;
    await new Promise((r) => setImmediate(r));
    // s-1 said ready and its relaunch waits on the terminal: it is still running.
    expect(readClaim(sb.env, "s-1")?.state).toBe("ready");

    h.add("s-2", "work");
    h.advance(60_000);
    const second = await tick(fakeIo(sb.env), h.deps, memory);
    await second?.instructed;
    expect(h.typed.filter((x) => x.to === "s-2").map((x) => x.text)).toEqual(["pause for side"]);
    expect(readClaim(sb.env, "s-1")?.state).toBe("ready");

    release();
    await memory.queue.drained();
    expect([readClaim(sb.env, "s-1")?.state, readClaim(sb.env, "s-2")?.state]).toEqual(["done", "done"]);
  });

  it("counts the rotations of the last hour in assignments.json against a target", async () => {
    writeConfig(ROTATE);
    for (const id of ["a", "b", "c"])
      recordAssignment(sb.env, { sessionId: id, source: "work", target: "personal", at: T0S - 600 });
    const h = host(
      [{ id: "s-1", profile: "work" }],
      [usageOf("work", 97), usageOf("personal", 10), usageOf("side", 20)],
    );
    await run(h, "watch", "--once");
    // personal: 60 points of room less 30 handed out; side: 50.
    expect(readClaim(sb.env, "s-1")?.target).toBe("side");
  });

  it("never types into a session whose pid now belongs to another process", async () => {
    writeConfig(`${ROTATE}ready_timeout = "2m"\n`);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    for (const p of h.procs.values()) p.start = START_MS + 3_600_000;
    await run(h, "watch", "--once");
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toMatchObject({ state: "stale" });
  });

  it("asks claude auth status once per profile across ticks", async () => {
    writeConfig(ROTATE);
    const h = host([], [usageOf("work", 10), usageOf("personal", 10), usageOf("side", 10)]);
    const memory = watchMemory();
    await fullTick(h, memory);
    h.advance(60_000);
    await fullTick(h, memory);
    expect(h.authCalls.sort()).toEqual(["personal", "side", "work"]);
  });
});

describe("when a rotation cannot go on", () => {
  const where = (h: Host) => [...h.procs.values()].map((p) => [p.sessionId, p.profile]);

  it("a stop during the ready wait ends nothing and lets go of the claim", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)], {
      noReady: true,
    });
    const memory = watchMemory();
    const sleep = h.deps.sleep;
    h.deps.sleep = async (ms) => {
      await sleep(ms);
      if (h.deps.now() >= T0 + 120_000) memory.stop.abort();
    };
    await fullTick(h, memory);
    expect(h.typed.map((x) => x.text)).toEqual(["pause for personal"]);
    expect(where(h)).toEqual([["s-1", "work"]]);
    expect(readClaim(sb.env, "s-1")).toMatchObject({ state: "stale", note: expect.stringMatching(/stopped/) });
    expect(events("stopped")).toHaveLength(1);
  });

  it("skips a session that no target can resume, since it cannot see the transcript", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)], {
      blind: ["personal"],
    });
    await run(h, "watch", "--once");
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toBeUndefined();
    expect(events("decision")).toEqual([
      expect.objectContaining({ kind: "skip", reason: expect.stringMatching(/can see this conversation/) }),
    ]);
  });

  it("fails with the session still running when the terminal does not answer before the end", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)], {
      aliveError: "tmux did not answer",
    });
    await run(h, "watch", "--once");
    expect(h.typed.map((x) => x.text)).toEqual(["pause for personal"]);
    expect(where(h)).toEqual([["s-1", "work"]]);
    expect(readClaim(sb.env, "s-1")).toMatchObject({ state: "failed", note: expect.stringMatching(/runs on/) });
  });

  it("lets go of a session that is never idle, and moves it once it is", async () => {
    writeConfig(ROTATE);
    const usage = [usageOf("work", 97), usageOf("personal", 10)];
    const h = host([{ id: "s-1", profile: "work" }], usage);
    for (const p of h.procs.values()) p.status = "busy";
    const memory = watchMemory();
    await fullTick(h, memory);
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toMatchObject({ state: "stale", note: expect.stringMatching(/never idle/) });

    // Past the 30 minute gap, with the turn over and a fresh snapshot that still rises: it moves.
    h.advance(21 * 60_000);
    for (const p of h.procs.values()) p.status = "idle";
    for (const u of usage) u.updatedAt = h.deps.now() / 1000 - 60;
    usage[0]!.fiveHour!.used = 98;
    await fullTick(h, memory);
    expect(readClaim(sb.env, "s-1")?.state).toBe("done");
    expect(where(h)).toEqual([["s-1", "personal"]]);
  });

  it("goes on to the ready wait when the pause prompt may not have arrived", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    const open = h.deps.driver;
    h.deps.driver = (ref, setting, env) => {
      const d = open(ref, setting, env);
      return (
        d && {
          ...d,
          async send(r, text, opts) {
            if (text.startsWith("pause for")) throw new Error("no answer in time");
            await d.send(r, text, opts);
          },
        }
      );
    };
    await run(h, "watch", "--once");
    expect(h.typed.map((x) => x.text.split(" ")[0])).toEqual(["/exit", "cd"]);
    expect(readClaim(sb.env, "s-1")).toMatchObject({
      state: "done",
      note: expect.stringMatching(/may not have arrived: no answer in time/),
    });
  });
});

describe("what the watcher writes", () => {
  it("logs a session with no terminal driver once, not every tick", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work", terminal: null }], [usageOf("work", 97), usageOf("personal", 10)]);
    const memory = watchMemory();
    await fullTick(h, memory);
    await fullTick(h, memory);
    expect(events("decision")).toEqual([
      expect.objectContaining({ sessionId: "s-1", kind: "skip", reason: "no terminal driver" }),
    ]);
    expect(readClaim(sb.env, "s-1")).toBeUndefined();
  });

  it("logs a decision again only when it changes, not when its numbers do", async () => {
    writeConfig(ROTATE);
    recordAssignment(sb.env, { sessionId: "s-1", source: "personal", target: "work", at: T0S - 300 });
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    const memory = watchMemory();
    await fullTick(h, memory);
    h.advance(60_000);
    await fullTick(h, memory);
    expect(events("decision")).toEqual([
      expect.objectContaining({ sessionId: "s-1", kind: "skip", reason: "rotated 5 min ago" }),
    ]);
  });

  it("reports a log it cannot write on stderr instead of rejecting, so the watcher lives on", async () => {
    writeConfig(ROTATE);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    const open = h.deps.driver;
    // The pause prompt fails and the log has become unwritable by then: logging the failure fails too.
    h.deps.driver = (ref, setting, env) => {
      const d = open(ref, setting, env);
      return (
        d && {
          ...d,
          async send() {
            const log = join(rotateDir(), "log.jsonl");
            rmSync(log);
            mkdirSync(log);
            throw new Error("terminal gone");
          },
        }
      );
    };
    const io = fakeIo(sb.env);
    const done = await tick(io, h.deps, watchMemory());
    await expect(done?.instructed).resolves.toBeUndefined();
    expect(io.errors.join("\n")).toMatch(/^turno rotate: /);
  });

  it("moves log.jsonl to log.1.jsonl once it passes the size limit", () => {
    const big = `${JSON.stringify({ at: T0S, event: "decision", note: "x".repeat(1000) })}\n`.repeat(
      Math.ceil(LOG_MAX_BYTES / 1000) + 10,
    );
    sb.write(relative(sb.home, join(rotateDir(), "log.jsonl")), big);
    appendLog(sb.env, { at: T0S, event: "cleared", sessionId: "s-1" });
    expect(statSync(join(rotateDir(), "log.1.jsonl")).size).toBe(Buffer.byteLength(big));
    expect(readLog(sb.env, 10)).toEqual([{ at: T0S, event: "cleared", sessionId: "s-1" }]);
  });

  it("keeps one sample per snapshot for the last hour, and writes the file only when they change", async () => {
    writeConfig(ROTATE);
    const file = join(rotateDir(), "samples.json");
    sb.write(
      relative(sb.home, file),
      JSON.stringify({
        version: 1,
        samples: [
          { profile: "work", at: T0S - 2 * 3600, fiveHour: 5, week: 1 },
          { profile: "work", at: T0S - 1200, fiveHour: 80, week: 9 },
        ],
      }),
    );
    const h = host([], [usageOf("work", 90), usageOf("personal", 10)]);
    const memory = watchMemory();
    await fullTick(h, memory);
    utimesSync(file, 1000, 1000);
    await fullTick(h, memory);
    expect(statSync(file).mtimeMs).toBe(1_000_000);
    expect(readSamples(sb.env)).toEqual([
      { profile: "work", at: T0S - 1200, fiveHour: 80, week: 9 },
      { profile: "work", at: T0S - 60, fiveHour: 90, week: 10 },
      { profile: "personal", at: T0S - 60, fiveHour: 10, week: 10 },
    ]);
  });
});

describe("stale, failed and done claims", () => {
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
    const memory = watchMemory();
    await fullTick(h, memory);
    await fullTick(h, memory);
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

  it("rotates the session of a stale claim again from the start, never resuming the old one", async () => {
    writeConfig(ROTATE);
    writeClaim(sb.env, claim("instructed", 31));
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 97), usageOf("personal", 10)]);
    await run(h, "watch", "--once");
    expect(readLog(sb.env, 100).map((e) => e.event)).toEqual(
      expect.arrayContaining(["stale", "stale-replaced", "claimed"]),
    );
    expect(h.typed[0]).toEqual({ to: "s-1", text: "pause for personal" });
    expect(readClaim(sb.env, "s-1")).toMatchObject({ startedAt: T0S, state: "done" });
  });

  it("drops done claims older than a day", async () => {
    writeConfig(ROTATE);
    writeClaim(sb.env, claim("done", 25 * 60));
    writeClaim(sb.env, { ...claim("done", 60), sessionId: "s-2" });
    await fullTick(host([], []), watchMemory());
    expect([readClaim(sb.env, "s-1"), readClaim(sb.env, "s-2")?.state]).toEqual([undefined, "done"]);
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
    writeConfig(`${ROTATE}exclude = ["side"]\n`);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 50), usageOf("side", 0)]);
    expect((await run(h, "now", "s-1", "--to", "side")).code).toBe(2);
    expect(h.typed).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toBeUndefined();
  });

  it("now refuses a target that is logged out or exhausted", async () => {
    writeConfig(`[profiles.work]\n[profiles.personal]\n[profiles.side]\n\n${ROTATE}`);
    markExhausted("side", T0S + 3600, sb.env);
    const h = host([{ id: "s-1", profile: "work" }], [usageOf("work", 50), usageOf("personal", 0)], {
      loggedOut: ["personal"],
    });
    expect((await run(h, "now", "s-1", "--to", "personal")).code).toBe(2);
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
