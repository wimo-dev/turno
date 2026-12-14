import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RotateConfig } from "../src/core/config.js";
import { paths } from "../src/core/paths.js";
import type { Decision } from "../src/core/rotate/decide.js";
import { type RotateDeps, finish, instruct, launchCommand, renderPrompt, rotateOne } from "../src/core/rotate/run.js";
import type { RotatableSession, TerminalRef } from "../src/core/rotate/sessions.js";
import {
  type Claim,
  isPaused,
  markReady,
  readClaim,
  setPaused,
  markStale,
  takeOverClaim,
  touchClaim,
  writeClaim,
} from "../src/core/rotate/state.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

/** The fake clock starts here, in epoch milliseconds. */
const T0 = 1_800_000_000_000;
const T0S = T0 / 1000;

const config: RotateConfig = {
  enabled: true,
  threshold: 95,
  exclude: [],
  pool: [],
  launcher: "turno",
  terminal: "auto",
  pausePrompt: "pause, then go to {target}",
  resumePrompt: "resume, you came from {source}",
  readyTimeoutMs: 10 * 60_000,
};

const decision: Extract<Decision, { kind: "rotate" }> = {
  kind: "rotate",
  sessionId: "s-1",
  source: "work",
  target: "personal",
  percent: 96,
  window: "fiveHour",
  resetIn: 7200,
};

const pane: TerminalRef = { kind: "tmux", pane: "%3" };

const session: RotatableSession = {
  sessionId: "s-1",
  pid: 4242,
  profile: "work",
  cwd: "/home/me/repo/sub",
  firstCwd: "/home/me/repo",
  status: "idle",
  name: "fix tests",
  terminal: pane,
};

const PAUSE = "pause, then go to personal";
const LAUNCH = launchCommand("turno", "personal", "s-1", "/home/me/repo", "resume, you came from work");

interface Call {
  /** Seconds since T0. */
  at: number;
  op: "send" | "create";
  text: string;
  ref?: TerminalRef;
  cwd?: string;
  title?: string;
  /** The session id `create` was given, to name a tmux session. */
  id?: string;
}

interface World {
  deps: RotateDeps;
  calls: Call[];
  signals: { at: number; pid: number; sig: NodeJS.Signals }[];
  /** Every pid rotate asked about. */
  asked: number[];
  /** Seconds since T0. */
  elapsed(): number;
  /** When `/exit` was typed, in seconds since T0. */
  exitAt(): number | undefined;
}

/**
 * A host in memory: a clock that moves only when rotate sleeps, a terminal that records what it gets, a
 * process table. By default the session is idle, says ready as soon as it reads the pause prompt, ends
 * on `/exit`, and comes back under the target once launched.
 */
function world(
  o: {
    status?: (at: number, w: World, sessionId: string) => string | undefined;
    sayReady?: boolean;
    pidAlive?: (w: World, pid: number) => boolean;
    alive?: () => Promise<boolean>;
    send?: (text: string) => Promise<void>;
    findSession?: (w: World) => { pid: number; profile: string } | undefined;
    /** A live process that may run the conversation; by default the one `findSession` finds. */
    anyCopy?: (w: World) => number | undefined;
    exhausted?: boolean;
    /** Runs after each sleep of rotate, with the clock moved on. */
    onSleep?: (w: World) => void;
  } = {},
): World {
  let t = T0;
  const calls: Call[] = [];
  const signals: World["signals"] = [];
  const asked: number[] = [];
  const elapsed = () => (t - T0) / 1000;
  const launched = () => calls.some((c) => c.text === LAUNCH);
  const w: World = {
    calls,
    signals,
    asked,
    elapsed,
    exitAt: () => calls.find((c) => c.text === "/exit")?.at,
    deps: {
      env: sb.env,
      config,
      driver: {
        async send(ref, text) {
          calls.push({ at: elapsed(), op: "send", ref, text });
          if (text === PAUSE && o.sayReady !== false) markReady(sb.env, "s-1");
          await o.send?.(text);
        },
        async alive() {
          return o.alive ? o.alive() : true;
        },
        async create(cwd, title, command, id) {
          calls.push({ at: elapsed(), op: "create", cwd, title, text: command, id });
          return { kind: "tmux", pane: "%9" };
        },
      },
      now: () => t,
      async sleep(ms) {
        t += ms;
        o.onSleep?.(w);
      },
      pidAlive: (pid) => {
        asked.push(pid);
        return o.pidAlive ? o.pidAlive(w, pid) : w.exitAt() === undefined;
      },
      signal: (pid, sig) => {
        signals.push({ at: elapsed(), pid, sig });
      },
      findSession: () =>
        o.findSession ? o.findSession(w) : launched() ? { pid: 5000, profile: "personal" } : undefined,
      anyCopy: (id) => (o.anyCopy ? o.anyCopy(w) : w.deps.findSession(id)?.pid),
      sourceExhausted: () => o.exhausted ?? false,
      statusOf: (id) => (o.status ? o.status(elapsed(), w, id) : "idle"),
    },
  };
  return w;
}

/** Each line of log.jsonl, parsed. */
function log(): Record<string, unknown>[] {
  const file = join(paths(sb.env).state, "rotate", "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const texts = (w: World) => w.calls.map((c) => c.text);

describe("rotate: one rotation", () => {
  it("a fresh claim blocks a second rotation", async () => {
    const held: Claim = {
      version: 1,
      sessionId: "s-1",
      source: "work",
      target: "side",
      state: "instructed",
      startedAt: T0S - 29 * 60,
      updatedAt: T0S - 29 * 60,
      terminal: pane,
    };
    writeClaim(sb.env, held);
    const w = world();
    expect(await rotateOne(decision, session, w.deps)).toEqual(held);
    expect(w.calls).toEqual([]);
    expect(readClaim(sb.env, "s-1")).toEqual(held);

    // A failed one is left for a person, however old.
    const failed: Claim = { ...held, state: "failed", updatedAt: T0S - 5 * 60 * 60 };
    writeClaim(sb.env, failed);
    expect(await rotateOne(decision, session, w.deps)).toEqual(failed);
    expect(w.calls).toEqual([]);

    // With a long ready_timeout, a claim holds for ready_timeout and 5 minutes.
    const old = { ...held, startedAt: T0S - 40 * 60, updatedAt: T0S - 40 * 60 };
    writeClaim(sb.env, old);
    const patient = world();
    patient.deps.config = { ...config, readyTimeoutMs: 40 * 60_000 };
    expect(await rotateOne(decision, session, patient.deps)).toEqual(old);

    // One that made no progress for 30 minutes no longer holds the session, and the log says what it replaced.
    writeClaim(sb.env, { ...held, updatedAt: T0S - 30 * 60 });
    expect((await rotateOne(decision, session, w.deps)).state).toBe("done");
    expect(log()).toContainEqual(
      expect.objectContaining({ event: "stale-replaced", oldState: "instructed", oldStartedAt: T0S - 29 * 60 }),
    );
  });

  it("an owned claim stays fresh while it waits", async () => {
    // Started long ago but updated a minute ago: its owner is still at work, so it is not taken over.
    const busy: Claim = {
      version: 1,
      sessionId: "s-1",
      source: "work",
      target: "side",
      state: "instructed",
      startedAt: T0S - 60 * 60,
      updatedAt: T0S - 60,
    };
    writeClaim(sb.env, busy);
    const w = world();
    expect(await rotateOne(decision, session, w.deps)).toEqual(busy);
    expect(w.calls).toEqual([]);

    // s-1 is instructed (and says ready), then waits its turn while this process works on s-2 for 40
    // minutes: every wait refreshes it, and keeps its ready.
    sb.cleanup();
    sb = sandbox();
    let oldest = 0;
    const host = world({
      status: (_at, _x, id) => (id === "s-2" ? "busy" : "idle"),
      onSleep: (x) => {
        const c = readClaim(sb.env, "s-1");
        if (c) oldest = Math.max(oldest, T0S + x.elapsed() - c.updatedAt);
      },
    });
    host.deps.config = { ...config, readyTimeoutMs: 40 * 60_000 };
    const first = await instruct(decision, session, host.deps);
    expect(first.state).toBe("instructed");
    const other = { ...session, sessionId: "s-2", pid: 4343 };
    expect((await instruct({ ...decision, sessionId: "s-2" }, other, host.deps)).state).toBe("stale");
    expect(host.elapsed()).toBe(40 * 60);
    expect(oldest).toBeLessThanOrEqual(60);
    expect(readClaim(sb.env, "s-1")?.state).toBe("ready");
    expect((await finish(first, session, host.deps)).state).toBe("done");
    expect(log().some((e) => e.event === "not-confirmed")).toBe(false);
  });

  it("two rotations never both take a session", async () => {
    const stale: Claim = {
      version: 1,
      sessionId: "s-1",
      source: "work",
      target: "side",
      state: "instructed",
      startedAt: T0S - 60 * 60,
      updatedAt: T0S - 60 * 60,
    };
    writeClaim(sb.env, stale);
    const mine: Claim = { ...stale, target: "personal", state: "claimed", startedAt: T0S, updatedAt: T0S };
    // Both read the same stale claim; one replaces it.
    expect(takeOverClaim(sb.env, stale, mine)).toBe(true);
    expect(takeOverClaim(sb.env, stale, { ...mine, target: "side" })).toBe(false);
    expect(readClaim(sb.env, "s-1")).toEqual(mine);

    // A claim that appears between the read and the exclusive create (here one turno cannot read) wins.
    sb.cleanup();
    sb = sandbox();
    const file = join(paths(sb.env).state, "rotate", "s-1.json");
    sb.write(file.slice(sb.home.length + 1), "{ half");
    const w = world();
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim.state).toBe("failed");
    expect(w.calls).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{ half");
  });

  it("waits for idle before typing", async () => {
    const w = world({ status: (at) => (at < 180 ? "busy" : "idle") });
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim.state).toBe("done");
    expect(w.calls[0]).toMatchObject({ at: 180, text: PAUSE });

    // Never idle, and the source runs out after 3 minutes: no prompt is typed, the wait ends there, and
    // the session (not idle, so no /exit) is ended with SIGTERM before the launch.
    sb.cleanup();
    sb = sandbox();
    const never = world({
      status: () => "waiting",
      sayReady: false,
      pidAlive: (x) => x.signals.length === 0,
      onSleep: (x) => {
        if (x.elapsed() >= 180) x.deps.sourceExhausted = () => true;
      },
    });
    const moved = await rotateOne(decision, session, never.deps);
    expect(moved.state).toBe("done");
    expect(texts(never)).toEqual([LAUNCH]);
    expect(never.signals.map((x) => [x.at, x.sig])).toEqual([[200, "SIGTERM"]]);
    expect(log()).toContainEqual(
      expect.objectContaining({ event: "instructed", note: expect.stringMatching(/ran out/) }),
    );
  });

  it("goes on without ready when the source runs out", async () => {
    const w = world({ sayReady: false, exhausted: true });
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim.state).toBe("done");
    expect(w.exitAt()).toBe(0);
    expect(log()).toContainEqual(expect.objectContaining({ sessionId: "s-1", event: "not-confirmed" }));
  });

  it("gives the session the whole ready_timeout after the pause prompt", async () => {
    // Busy for 9 of its 10 minutes: once idle, it still gets 10 minutes to say ready.
    const w = world({ status: (at) => (at < 540 ? "busy" : "idle"), sayReady: false });
    expect((await rotateOne(decision, session, w.deps)).state).toBe("done");
    expect(w.calls[0]).toMatchObject({ at: 540, text: PAUSE });
    expect(w.exitAt()).toBe(540 + 600);
    expect(log()).toContainEqual(expect.objectContaining({ event: "not-confirmed", reason: "ready_timeout passed" }));
  });

  it("lets the pause turn finish before typing /exit", async () => {
    // `turno rotate ready` runs inside the pause turn: the session is busy when ready arrives, idle 4 s later.
    const w = world({ status: (at, x) => (x.calls.length > 0 && at < 4 ? "busy" : "idle") });
    expect((await rotateOne(decision, session, w.deps)).state).toBe("done");
    expect(w.exitAt()).toBe(4);
    expect(w.signals).toEqual([]);
  });

  it("types /exit only into an idle session", async () => {
    // The source ran out and the session shows a dialog: Enter would answer it, so after 20 s SIGTERM ends it.
    const w = world({
      status: (_at, x) => (x.calls.length ? "waiting" : "idle"),
      sayReady: false,
      exhausted: true,
      pidAlive: (x) => x.signals.length === 0,
    });
    expect((await rotateOne(decision, session, w.deps)).state).toBe("done");
    expect(texts(w)).toEqual([PAUSE, LAUNCH]);
    expect(w.signals).toEqual([{ at: 20, pid: 4242, sig: "SIGTERM" }]);
  });

  it("leaves a process that is already gone alone", async () => {
    const w = world({ pidAlive: () => false });
    expect((await rotateOne(decision, session, w.deps)).state).toBe("done");
    expect(texts(w)).toEqual([PAUSE, LAUNCH]);
    expect(w.signals).toEqual([]);
  });

  it("ends nothing when the conversation moved to another pid, and launches nothing while a copy may run", async () => {
    // The session was listed with pid 4242; it runs as 5001 by the time it would be ended: its old terminal
    // may host something else now.
    const moved = world({ findSession: () => ({ pid: 5001, profile: "work" }) });
    const claim = await rotateOne(decision, session, moved.deps);
    expect(claim).toMatchObject({ state: "failed", note: expect.stringMatching(/moved to process 5001/) });
    expect(texts(moved)).toEqual([PAUSE]);
    expect(moved.signals).toEqual([]);

    // The old pid is gone, and a process whose start cannot be told apart still names the conversation.
    sb.cleanup();
    sb = sandbox();
    const copy = world({ findSession: () => undefined, anyCopy: () => 5001, pidAlive: () => false });
    const held = await rotateOne(decision, session, copy.deps);
    expect(held).toMatchObject({ state: "failed", note: expect.stringMatching(/process 5001 runs this conversation/) });
    expect(texts(copy)).toEqual([PAUSE]);
  });

  it("does not launch while the old pid lives", async () => {
    // Outlives /exit and SIGTERM, ends on SIGKILL.
    const w = world({ pidAlive: (x) => !x.signals.some((s) => s.sig === "SIGKILL") });
    expect((await rotateOne(decision, session, w.deps)).state).toBe("done");
    const exit = w.exitAt() ?? Number.NaN;
    expect(w.signals).toEqual([
      { at: exit + 20, pid: 4242, sig: "SIGTERM" },
      { at: exit + 30, pid: 4242, sig: "SIGKILL" },
    ]);
    const launch = w.calls.find((c) => c.text === LAUNCH);
    expect(launch?.at).toBeGreaterThanOrEqual(exit + 30);

    // Outlives SIGKILL too: no launch at all.
    sb.cleanup();
    sb = sandbox();
    const stuck = world({ pidAlive: () => true });
    const claim = await rotateOne(decision, session, stuck.deps);
    expect(claim.state).toBe("failed");
    expect(stuck.elapsed()).toBe((stuck.exitAt() ?? Number.NaN) + 35);
    expect(texts(stuck)).toEqual([PAUSE, "/exit"]);
  });

  it("relaunches in the same terminal", async () => {
    const w = world();
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim.state).toBe("done");
    expect(claim.newTerminal).toBeUndefined();
    expect(w.calls.map((c) => [c.op, c.ref, c.text])).toEqual([
      ["send", pane, PAUSE],
      ["send", pane, "/exit"],
      ["send", pane, LAUNCH],
    ]);
    expect(log().map((e) => e.event)).toEqual(["claimed", "instructed", "ready", "ended", "launched", "done"]);
  });

  it("creates a terminal when the old one closed", async () => {
    const w = world({ alive: async () => false });
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim.state).toBe("done");
    expect(w.calls.at(-1)).toMatchObject({
      op: "create",
      cwd: "/home/me/repo",
      title: "fix tests",
      text: LAUNCH,
      id: "s-1",
    });
    expect(claim.newTerminal).toEqual({ kind: "tmux", pane: "%9" });
    expect(readClaim(sb.env, "s-1")?.newTerminal).toEqual({ kind: "tmux", pane: "%9" });
    // The log names the new terminal on the launched entry, and only there.
    expect(log().filter((e) => "newTerminal" in e)).toEqual([
      expect.objectContaining({ event: "launched", newTerminal: { kind: "tmux", pane: "%9" } }),
    ]);
  });

  it("asks the terminal again once after the end, and leaves the line to continue by hand when it never answers", async () => {
    // It answers before the end, then never again.
    let asked = 0;
    const w = world({
      alive: () => (asked++ === 0 ? Promise.resolve(true) : Promise.reject(new Error("tmux did not answer"))),
    });
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim.state).toBe("failed");
    expect(asked).toBe(3);
    expect(claim.note).toMatch(/tmux did not answer/);
    expect(claim.note).toContain(`to continue it by hand: ${LAUNCH}`);
    expect(texts(w)).toEqual([PAUSE, "/exit"]);
    // The line is on the ended claim already: a watcher killed before the launch still leaves it.
    expect(log()).toContainEqual(
      expect.objectContaining({ event: "ended", note: expect.stringContaining(`to continue it by hand: ${LAUNCH}`) }),
    );
  });

  it("verifies the new session", async () => {
    const late = world({
      findSession: (x) => (x.elapsed() >= 30 ? { pid: 5000, profile: "personal" } : undefined),
    });
    expect((await rotateOne(decision, session, late.deps)).state).toBe("done");

    sb.cleanup();
    sb = sandbox();
    const never = world({ findSession: () => undefined });
    const claim = await rotateOne(decision, session, never.deps);
    expect(claim.state).toBe("failed");
    const launch = never.calls.find((c) => c.text === LAUNCH)?.at ?? Number.NaN;
    expect(never.elapsed()).toBe(launch + 120);
    expect(texts(never).filter((t) => t === LAUNCH)).toHaveLength(1);
  });

  it("never retries an ambiguous /exit", async () => {
    // On to SIGTERM, which ends the process here.
    const exit = world({
      send: (t) => (t === "/exit" ? Promise.reject(new Error("no answer in time")) : Promise.resolve()),
      pidAlive: (x) => x.signals.length === 0,
    });
    const done = await rotateOne(decision, session, exit.deps);
    expect(done.state).toBe("done");
    expect(done.note).toMatch(/no answer in time/);
    expect(exit.signals.map((s) => s.sig)).toEqual(["SIGTERM"]);
    expect(texts(exit).filter((t) => t === "/exit")).toHaveLength(1);
  });

  it("lets go, ending nothing, when config.toml now excludes the source or the target", async () => {
    for (const exclude of [["work"], ["personal"]]) {
      sb.cleanup();
      sb = sandbox();
      const w = world();
      w.deps.freshConfig = () => ({ ...config, exclude });
      const claim = await rotateOne(decision, session, w.deps);
      expect(claim).toMatchObject({ state: "stale", note: expect.stringMatching(`${exclude[0]} is excluded now`) });
      expect(texts(w)).toEqual([PAUSE]);
      expect(w.signals).toEqual([]);
    }
  });

  it("stops, ending nothing, once a tick marked its claim stale, and its heartbeat no longer refreshes it", async () => {
    // The owner was away past the threshold (host asleep): a tick marks the claim stale during the ready wait.
    const w = world({
      sayReady: false,
      onSleep: (x) => {
        const c = readClaim(sb.env, "s-1");
        if (x.elapsed() >= 120 && c && c.state !== "stale") markStale(sb.env, c);
      },
    });
    const claim = await rotateOne(decision, session, w.deps);
    expect(claim).toMatchObject({ state: "stale", note: expect.stringContaining("marked stale meanwhile") });
    expect(texts(w)).toEqual([PAUSE]);
    expect(w.signals).toEqual([]);
    expect(readClaim(sb.env, "s-1")?.state).toBe("stale");
    expect(touchClaim(sb.env, "s-1", claim.startedAt, T0S + 900)).toBe(false);
    expect(readClaim(sb.env, "s-1")?.updatedAt).toBeLessThan(T0S + 900);
  });

  it("finish leaves alone a claim this run did not take", async () => {
    const other: Claim = {
      version: 1,
      sessionId: "s-1",
      source: "work",
      target: "personal",
      state: "instructed",
      startedAt: T0S,
      updatedAt: T0S,
      terminal: pane,
    };
    writeClaim(sb.env, other);
    const w = world();
    expect(await finish(other, session, w.deps)).toEqual(other);
    expect(w.calls).toEqual([]);
  });
});

describe("rotate: prompts and the launch line", () => {
  it("renderPrompt fills every placeholder", () => {
    expect(
      renderPrompt("{source} {percent}% {reset_in} -> {target} ({session}); again {target}", {
        target: "personal",
        source: "work",
        percent: 96,
        resetIn: "2h06m",
        session: "s-1",
      }),
    ).toBe("work 96% 2h06m -> personal (s-1); again personal");
  });

  it("launchCommand quotes a cwd and a prompt with spaces and quotes", () => {
    expect(launchCommand("mylauncher", "side", "abc-123", "/home/me/my repo", `it's "done"`)).toBe(
      `cd '/home/me/my repo' && mylauncher side --resume abc-123 'it'\\''s "done"'`,
    );
  });
});

describe("rotate: state files", () => {
  const rotateFiles = () => readdirSync(join(paths(sb.env).state, "rotate"));

  it("takeOverClaim removes its marker when the claim changed meanwhile, so a later takeover still works", () => {
    const stale: Claim = {
      version: 1,
      sessionId: "s-1",
      source: "work",
      target: "side",
      state: "instructed",
      startedAt: T0S - 60 * 60,
      updatedAt: T0S - 60 * 60,
    };
    // Its owner wrote it after it was read.
    writeClaim(sb.env, { ...stale, updatedAt: T0S - 60 });
    const mine: Claim = { ...stale, state: "claimed", startedAt: T0S, updatedAt: T0S };
    expect(takeOverClaim(sb.env, stale, mine)).toBe(false);
    expect(rotateFiles().filter((f) => f.includes(".stale-"))).toEqual([]);
    expect(takeOverClaim(sb.env, { ...stale, updatedAt: T0S - 60 }, mine)).toBe(true);
    expect(readClaim(sb.env, "s-1")).toEqual(mine);
  });

  it("replaces a done claim with no marker and no stale-replaced entry", async () => {
    writeClaim(sb.env, {
      version: 1,
      sessionId: "s-1",
      source: "personal",
      target: "work",
      state: "done",
      startedAt: T0S - 3 * 60 * 60,
      updatedAt: T0S - 3 * 60 * 60,
    });
    expect((await rotateOne(decision, session, world().deps)).state).toBe("done");
    expect(rotateFiles().filter((f) => f.includes(".stale-"))).toEqual([]);
    expect(log().map((e) => e.event)).not.toContain("stale-replaced");
  });

  it("markReady moves only an instructed claim to ready", () => {
    expect(markReady(sb.env, "s-1")).toBe(false);
    const base: Claim = {
      version: 1,
      sessionId: "s-1",
      source: "work",
      target: "personal",
      state: "claimed",
      startedAt: T0S,
      updatedAt: T0S,
    };
    writeClaim(sb.env, base);
    expect(markReady(sb.env, "s-1")).toBe(false);
    writeClaim(sb.env, { ...base, state: "instructed" });
    expect(markReady(sb.env, "s-1")).toBe(true);
    expect(readClaim(sb.env, "s-1")?.state).toBe("ready");
    expect(markReady(sb.env, "s-1")).toBe(false);
  });

  it("keeps claims, the log and the paused flag private", async () => {
    await rotateOne(decision, session, world().deps);
    setPaused(sb.env, true);
    expect(isPaused(sb.env)).toBe(true);
    const dir = join(paths(sb.env).state, "rotate");
    for (const f of ["s-1.json", "log.jsonl", "paused"]) expect(statSync(join(dir, f)).mode & 0o777, f).toBe(0o600);
    expect(log().every((e) => typeof e.at === "number" && Number.isInteger(e.at))).toBe(true);
    setPaused(sb.env, false);
    expect(isPaused(sb.env)).toBe(false);
  });
});
