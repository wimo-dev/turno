import { type Config, type RotateConfig, loadConfig } from "../../core/config.js";
import { exhaustedUntil } from "../../core/exhausted.js";
import { signalProcess } from "turno-core/process";
import { paths, profileDir } from "../../core/paths.js";
import { listProfiles } from "../../core/profiles.js";
import {
  ASSIGN_POINTS,
  type Decision,
  type History,
  type Sample,
  type Usage,
  bestTarget,
  decide,
  usedNow,
} from "../../core/rotate/decide.js";
import { type RotateDeps, TICK_MS, finish, instruct, ownsClaim, rotateOne } from "../../core/rotate/run.js";
import {
  type RotatableSession,
  type TerminalRef,
  processEnv,
  processStartMs,
  rotatableSessions,
  sameProcess,
  startedLater,
} from "../../core/rotate/sessions.js";
import {
  type Assignment,
  type Claim,
  appendLog,
  claimIsStale,
  clearClaim,
  isPaused,
  listClaims,
  listMarkers,
  markReady,
  markStale,
  pruneClaim,
  readAssignments,
  readClaim,
  readLog,
  readSamples,
  recordAssignment,
  setPaused,
  writeSamples,
} from "../../core/rotate/state.js";
import { type TerminalDriver, driverFor } from "../../core/rotate/terminal.js";
import { type LiveSession, liveSessions } from "../../core/sessions.js";
import { findTranscript } from "../../core/transcript.js";
import { DRY_RUN, JSON_FLAG, bool, flagsOf, parseFlags, str } from "../args.js";
import { Exit } from "../exit.js";
import { group } from "../group.js";
import { CliError, type Command, type Io, fail } from "../io.js";
import { emit, jsonOutput } from "../output.js";
import { limitsData } from "./limit.js";
import { loginState, usageSnapshot } from "./usage.js";

/**
 * `turno rotate`: the watcher that moves live sessions to another account before their limit, and the
 * commands around it. Everything the watcher learns of the host (sessions, usage, terminals, processes,
 * the clock) comes through `RotateCliDeps`, so tests run a tick against a host in memory.
 */

/** What the rotate commands read from the host and do to it. */
export interface RotateCliDeps {
  /** Epoch milliseconds. */
  now(): number;
  /** The pauses inside a rotation; never cut short. */
  sleep(ms: number): Promise<void>;
  /** The pause between two ticks of the watcher; ends early when `signal` aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  /** Live interactive sessions with their terminals. */
  sessions(env: NodeJS.ProcessEnv, config: Config): RotatableSession[];
  /** Every live session file, re-read on each call: status and pid of a session now. */
  live(env: NodeJS.ProcessEnv, config: Config): LiveSession[];
  /** The status line's usage snapshot of every Claude Code profile; reads files, starts nothing. */
  snapshots(env: NodeJS.ProcessEnv): Promise<Snapshot[]>;
  /** Whether a profile is logged in (`claude auth status`, a process); undefined when that cannot be told. */
  loggedIn(profile: string, env: NodeJS.ProcessEnv): Promise<boolean | undefined>;
  /** Whether `profile` sees the transcript of a conversation, so `--resume` under it finds the conversation. */
  canResume(env: NodeJS.ProcessEnv, config: Config, sessionId: string, profile: string): boolean;
  driver(
    ref: TerminalRef | undefined,
    setting: RotateConfig["terminal"],
    env: NodeJS.ProcessEnv,
  ): TerminalDriver | undefined;
  /** Whether a pid runs (`process.kill(pid, 0)`). */
  alive(pid: number): boolean;
  /** When a running process started, in epoch milliseconds; undefined when that cannot be read. */
  startOf(pid: number): number | undefined;
  signal(pid: number, sig: NodeJS.Signals): void;
}

/** A profile's usage as the status line last wrote it, before its login is known. */
export type Snapshot = Omit<Usage, "loggedIn">;

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
/** How long the watcher trusts what `claude auth status` said about a profile. */
const LOGIN_TTL = 30 * 60;
/** How many log entries `status` shows. */
const LAST = 20;

/**
 * The real host. Each call makes new caches, kept for the life of the command (the watcher's process):
 * the terminal variables of each process and the first folder of each session.
 */
export function hostDeps(): RotateCliDeps {
  const envs = new Map<string, Record<string, string> | undefined>();
  const firstCwds = new Map<string, string>();
  /** Conversations a profile was seen to reach ("<session> <profile>"): a transcript does not go away. */
  const reachable = new Set<string>();
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    wait: (ms, signal) =>
      new Promise<void>((r) => {
        if (signal.aborted) return r();
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          r();
        }
        signal.addEventListener("abort", done, { once: true });
      }),
    sessions(env, config) {
      const seen = new Set<string>();
      const list = rotatableSessions(
        env,
        config,
        (pid, procStart) => {
          // Keyed by the start too: a pid the system gives to another process later is another entry.
          const key = `${pid} ${procStart ?? ""}`;
          seen.add(key);
          if (!envs.has(key)) envs.set(key, processEnv(pid));
          return envs.get(key);
        },
        firstCwds,
      );
      for (const key of envs.keys()) if (!seen.has(key)) envs.delete(key);
      const ids = new Set(list.map((s) => s.sessionId));
      for (const id of firstCwds.keys()) if (!ids.has(id)) firstCwds.delete(id);
      return list;
    },
    live: (env, config) => liveSessions(env, config),
    snapshots: snapshotsOf,
    loggedIn: loginState,
    canResume(env, config, sessionId, profile) {
      const key = `${sessionId} ${profile}`;
      if (reachable.has(key)) return true;
      // A profile reads its own folder (its `projects` often links the hub's); the system profile the hub.
      const dirs = [profileDir(profile, env), ...(profile === config.system ? [paths(env).hub] : [])];
      const seen = dirs.some((dir) => {
        try {
          return findTranscript(dir, sessionId) !== undefined;
        } catch {
          return false;
        }
      });
      if (seen) reachable.add(key);
      return seen;
    },
    driver: (ref, setting, env) => driverFor(ref, setting, env),
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    startOf: processStartMs,
    signal: (pid, sig) => signalProcess(pid, sig),
  };
}

/** The usage snapshot of every Claude Code profile, from `limitsData` without the accounts (no process). */
async function snapshotsOf(env: NodeJS.ProcessEnv): Promise<Snapshot[]> {
  const claude = new Set(listProfiles(loadConfig(env), env, "claude"));
  return (await limitsData(env, false))
    .filter((r) => claude.has(r.profile))
    .map((r) => ({
      profile: r.profile,
      fiveHour: r.fiveHour,
      week: r.week,
      updatedAt: r.updatedAt,
      exhaustedUntil: r.exhaustedUntil,
    }));
}

/** What `claude auth status` said about each profile, and when (epoch seconds). */
export type Logins = Map<string, { at: number; value: boolean | undefined }>;

/**
 * Usage per Claude Code profile. A profile with no snapshot is left out: its usage is unknown, so it is
 * never a target and its sessions skip as "usage unknown". The login is asked only of a profile that can
 * be a target (not excluded, in the pool), and at most once per LOGIN_TTL through `logins`; an answer
 * that cannot be told counts as logged in, since the profile has a snapshot.
 */
async function usageOf(
  env: NodeJS.ProcessEnv,
  deps: RotateCliDeps,
  rc: RotateConfig | undefined,
  logins: Logins,
  now: number,
): Promise<Usage[]> {
  const snaps = (await deps.snapshots(env)).filter((s) => s.updatedAt !== null || s.fiveHour || s.week);
  const candidate = (profile: string) =>
    rc && !rc.exclude.includes(profile) && (!rc.pool.length || rc.pool.includes(profile));
  // The logins still to ask, all at once: each is a process of its own.
  const ask = snaps.filter((s) => {
    const known = logins.get(s.profile);
    return candidate(s.profile) && (!known || now - known.at >= LOGIN_TTL);
  });
  await Promise.all(
    ask.map(async (s) => {
      logins.set(s.profile, { at: now, value: await deps.loggedIn(s.profile, env) });
    }),
  );
  return snaps.map((snap) => ({
    ...snap,
    loggedIn: !candidate(snap.profile) || logins.get(snap.profile)?.value !== false,
  }));
}

const secondsOf = (ms: number) => Math.floor(ms / 1000);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The live session file of `sessionId` whose process is the one that wrote it (not a reused pid). */
function liveFile(deps: RotateCliDeps, env: NodeJS.ProcessEnv, config: Config, sessionId: string) {
  return deps
    .live(env, config)
    .find((s) => s.sessionId === sessionId && deps.alive(s.pid) && sameProcess(s.procStart, deps.startOf(s.pid)));
}

/** The windows of a profile's usage snapshot now, read from disk (no account lookup). */
function snapshotUsage(env: NodeJS.ProcessEnv, profile: string): Pick<Usage, "fiveHour" | "week"> {
  const limits = usageSnapshot(profile, env).rate_limits ?? {};
  const win = (w?: { used_percentage?: number; resets_at?: number }) =>
    w ? { used: Number(w.used_percentage) || 0, resetsAt: typeof w.resets_at === "number" ? w.resets_at : null } : null;
  return { fiveHour: win(limits.five_hour), week: win(limits.seven_day) };
}

/** Whether the source profile has run out: a window at 100% that has not reset, or an exhausted mark. */
function sourceExhausted(
  usage: Pick<Usage, "fiveHour" | "week">,
  env: NodeJS.ProcessEnv,
  profile: string,
  now: number,
): boolean {
  if (exhaustedUntil(profile, env, now) !== undefined) return true;
  return usedNow(usage.fiveHour, now) >= 100 || usedNow(usage.week, now) >= 100;
}

/** The deps of one rotation: its driver, the pid and source it is about, and the stop it obeys. */
function rotationDeps(
  deps: RotateCliDeps,
  env: NodeJS.ProcessEnv,
  config: Config,
  rc: RotateConfig,
  s: RotatableSession,
  driver: TerminalDriver,
  source: string,
  stop: AbortSignal | undefined,
): RotateDeps {
  return {
    env,
    config: rc,
    driver,
    now: () => deps.now(),
    sleep: (ms) => deps.sleep(ms),
    pidAlive: (pid) => deps.alive(pid) && (pid !== s.pid || sameProcess(s.procStart, deps.startOf(pid))),
    signal: (pid, sig) => deps.signal(pid, sig),
    findSession(id) {
      const f = liveFile(deps, env, config, id);
      return f ? { pid: f.pid, profile: f.profile ?? "" } : undefined;
    },
    anyCopy(id) {
      // A start that cannot be told apart counts as this conversation's process: never two copies.
      const f = deps
        .live(env, config)
        .find((x) => x.sessionId === id && deps.alive(x.pid) && !startedLater(x.procStart, deps.startOf(x.pid)));
      return f?.pid;
    },
    // The snapshot is read again each time: the source may run out while the session pauses.
    sourceExhausted: () => sourceExhausted(snapshotUsage(env, source), env, source, secondsOf(deps.now())),
    statusOf: (id) => liveFile(deps, env, config, id)?.status,
    // Counted for the caps and the headroom from the moment the claim is taken, before the pause.
    onClaimed: (c) =>
      recordAssignment(env, { sessionId: c.sessionId, source: c.source, target: c.target, at: c.startedAt }),
    freshConfig: () => loadConfig(env).rotate,
    ...(stop ? { stop } : {}),
  };
}

/** What the rotations of the last day say: per session, and per target in the last hour. */
function fromAssignments(list: Assignment[], now: number) {
  const history: History = {};
  const handedOut: Record<string, number> = {};
  const lastAssigned: Record<string, number> = {};
  for (const a of list) {
    const past = history[a.sessionId] ?? [];
    past.push(a.at);
    history[a.sessionId] = past;
    if (a.at > now - HOUR) handedOut[a.target] = (handedOut[a.target] ?? 0) + ASSIGN_POINTS;
    lastAssigned[a.target] = Math.max(lastAssigned[a.target] ?? 0, a.at);
  }
  return { history, handedOut, lastAssigned };
}

/** A claim holds its session when it failed (left for a person), or is neither done nor stale. */
function holds(c: Claim, now: number, rc: RotateConfig): boolean {
  return c.state === "failed" || (c.state !== "done" && !claimIsStale(c, now, rc));
}

/**
 * The relaunches, one at a time, on a promise chain the watcher owns. Ticks add to it and never wait for
 * it; the claims in it stay fresh through the owner's heartbeat, so no tick decides their sessions again.
 */
export class FinishQueue {
  private tail: Promise<void> = Promise.resolve();

  add(step: () => Promise<void>): void {
    this.tail = this.tail.then(() => step().catch(() => {}));
  }

  /** Resolves once every step added so far has run. */
  drained(): Promise<void> {
    return this.tail;
  }
}

/** What the watcher keeps between ticks, for the life of its process. */
export interface WatchMemory {
  /** The last decision logged per session, as its change key: a decision that did not change is not logged. */
  decisions: Map<string, string>;
  logins: Logins;
  queue: FinishQueue;
  /**
   * Aborted on a stop signal: every rotation that has ended nothing lets go of its claim, and the one
   * past `/exit` launches and skips its check, so the watcher exits within the service's stop timeout.
   */
  stop: AbortController;
}

export function watchMemory(): WatchMemory {
  return { decisions: new Map(), logins: new Map(), queue: new FinishQueue(), stop: new AbortController() };
}

/** A reason without its numbers ("rotated 12 min ago" and "rotated 13 min ago" are the same). */
const reasonClass = (reason: string) => reason.replace(/\d[\d.hmd%]*/g, "#");

/** The decision as the log says it, and the key that tells whether it changed: no number is in the key. */
function decisionEntry(d: Decision): { key: string; entry: Record<string, unknown> } {
  if (d.kind === "skip") return { key: `skip ${reasonClass(d.reason)}`, entry: { kind: d.kind, reason: d.reason } };
  if (d.kind === "no-target")
    return { key: `no-target ${d.source}`, entry: { kind: d.kind, source: d.source, percent: d.percent } };
  return {
    key: `rotate ${d.source} ${d.target}`,
    entry: { kind: d.kind, source: d.source, target: d.target, percent: d.percent, window: d.window },
  };
}

/** What one tick did: its decisions, and a promise that settles once each of its pause prompts went out (or its rotation let go) and the relaunch is queued. */
export interface Tick {
  decisions: Decision[];
  instructed: Promise<void>;
}

/** Keep the samples of the last hour and add one per profile whose snapshot changed; write only on a change. */
function sample(env: NodeJS.ProcessEnv, usage: Usage[], now: number): Sample[] {
  const before = readSamples(env);
  const samples = before.filter((s) => s.at > now - HOUR);
  let changed = samples.length !== before.length;
  for (const u of usage) {
    if (u.updatedAt === null || u.updatedAt <= now - HOUR) continue;
    if (samples.some((s) => s.profile === u.profile && s.at === u.updatedAt)) continue;
    samples.push({
      profile: u.profile,
      at: u.updatedAt,
      fiveHour: u.fiveHour?.used ?? null,
      week: u.week?.used ?? null,
    });
    changed = true;
  }
  if (changed) writeSamples(env, samples);
  return samples;
}

/**
 * The sessions whose claim holds them, and of those the ones that failed; marks stale claims (logged
 * once) and drops done claims past a day.
 */
function heldSessions(
  env: NodeJS.ProcessEnv,
  rc: RotateConfig,
  now: number,
): { claimed: Set<string>; failed: Set<string> } {
  const claimed = new Set<string>();
  const failed = new Set<string>();
  for (const c of listClaims(env)) {
    if (c.state === "failed") {
      failed.add(c.sessionId);
      continue;
    }
    if (c.state === "done") {
      if (now - c.updatedAt > DAY) pruneClaim(env, c);
      continue;
    }
    if (c.state !== "stale" && claimIsStale(c, now, rc)) {
      if (markStale(env, c)) {
        appendLog(env, { at: now, sessionId: c.sessionId, event: "stale", oldState: c.state, startedAt: c.startedAt });
        continue;
      }
      // Its owner wrote it meanwhile (or holds the lock): judge what is on disk now.
      const again = readClaim(env, c.sessionId);
      if (!again || holds(again, now, rc)) claimed.add(c.sessionId);
      continue;
    }
    if (holds(c, now, rc)) claimed.add(c.sessionId);
  }
  return { claimed, failed };
}

/**
 * One tick of the watcher: samples, claims, the decision, then the pause prompts, all at once. The tick
 * does not wait for them: each one that went out joins the relaunch queue, in the order of the decisions.
 * Undefined while paused or with rotate off, and then nothing is read or written.
 */
export async function tick(io: Io, deps: RotateCliDeps, memory: WatchMemory): Promise<Tick | undefined> {
  const env = io.env;
  const config = loadConfig(env);
  const rc = config.rotate;
  if (!rc?.enabled || isPaused(env)) return undefined;
  const now = secondsOf(deps.now());

  const usage = await usageOf(env, deps, rc, memory.logins, now);
  const samples = sample(env, usage, now);
  const { claimed, failed } = heldSessions(env, rc, now);

  // The decision, over the sessions rotate can type into and whose profile is sure.
  const sessions = deps.sessions(env, config);
  const drivers = new Map<string, TerminalDriver>();
  const decisions: Decision[] = [];
  for (const s of sessions) {
    if (s.profileUnknown) {
      decisions.push({ kind: "skip", sessionId: s.sessionId, reason: "profile unknown" });
      continue;
    }
    const driver = deps.driver(s.terminal, rc.terminal, env);
    if (driver) drivers.set(s.sessionId, driver);
    else decisions.push({ kind: "skip", sessionId: s.sessionId, reason: "no terminal driver" });
  }
  const { history, handedOut, lastAssigned } = fromAssignments(readAssignments(env, now), now);
  decisions.push(
    ...decide({
      now,
      config: rc,
      sessions: sessions.filter((s) => drivers.has(s.sessionId)),
      usage,
      samples,
      history,
      claimed,
      failed,
      handedOut,
      lastAssigned,
      canResume: (id, target) => deps.canResume(env, config, id, target),
    }),
  );
  const live = new Set(sessions.map((s) => s.sessionId));
  for (const id of memory.decisions.keys()) if (!live.has(id)) memory.decisions.delete(id);
  for (const d of decisions) {
    const { key, entry } = decisionEntry(d);
    if (memory.decisions.get(d.sessionId) === key) continue;
    memory.decisions.set(d.sessionId, key);
    appendLog(env, { at: now, sessionId: d.sessionId, event: "decision", ...entry });
  }

  // Every pause prompt of the tick at once, so all sessions pause while quota remains. Each claim is on
  // disk before `instruct` first waits, so the next tick already sees it. Each one joins the relaunch
  // queue as soon as its prompt went out, not after the slowest of the tick.
  const bySession = new Map(sessions.map((s) => [s.sessionId, s]));
  const moves = decisions.flatMap((d) => {
    const s = bySession.get(d.sessionId);
    const driver = drivers.get(d.sessionId);
    return d.kind === "rotate" && s && driver
      ? [{ d, s, deps: rotationDeps(deps, env, config, rc, s, driver, d.source, memory.stop.signal) }]
      : [];
  });
  const logError = (sessionId: string, err: unknown) =>
    appendLog(env, { at: secondsOf(deps.now()), sessionId, event: "error", note: messageOf(err) });
  // Nobody awaits this in the watch loop, so it must never reject: a log that cannot be written is
  // reported on stderr, and the watcher goes on with the rotations in progress.
  const instructed = Promise.all(
    moves.map((m) =>
      instruct(m.d, m.s, m.deps)
        .then(
          (claim) => {
            if (!ownsClaim(claim) || claim.state !== "instructed") return;
            memory.queue.add(async () => {
              try {
                await finish(claim, m.s, m.deps);
              } catch (err) {
                logError(m.d.sessionId, err);
              }
            });
          },
          (err) => logError(m.d.sessionId, err),
        )
        .catch((err) => {
          io.err(`turno rotate: ${messageOf(err)}`);
        }),
    ),
  ).then(() => {});
  return { decisions, instructed };
}

/** A decision in one line, for `watch --once`. */
function decisionLine(d: Decision): string {
  if (d.kind === "rotate") return `${d.sessionId}: rotate ${d.source} -> ${d.target} (${Math.floor(d.percent)}%)`;
  if (d.kind === "no-target") return `${d.sessionId}: no target for ${d.source} (${Math.floor(d.percent)}%)`;
  return `${d.sessionId}: skip, ${d.reason}`;
}

const OFF = "rotate is off: config.toml has no [rotate] table (or it says enabled = false)";

const WATCH_SPEC = { once: { type: "boolean" } } as const;

async function watch(args: string[], io: Io, deps: RotateCliDeps): Promise<number> {
  const p = parseFlags(args, WATCH_SPEC, 0);
  let on: boolean;
  try {
    on = Boolean(loadConfig(io.env).rotate?.enabled);
  } catch (err) {
    // A service that exits here is started again every few seconds until config.toml is fixed: it says so
    // once and goes into the loop, where each tick reports the error.
    if (!io.env.TURNO_ROTATE_SERVICE || bool(p, "once")) throw err;
    io.err(`turno rotate: ${messageOf(err)}`);
    on = true;
  }
  if (!on) {
    io.out(OFF);
    // A service the manager restarts after any exit would start again every few seconds: it waits for the
    // table instead, as a running watcher does when it is turned off, and picks it up on the next tick.
    if (!io.env.TURNO_ROTATE_SERVICE || bool(p, "once")) return 0;
  }
  const memory = watchMemory();
  if (bool(p, "once")) {
    if (isPaused(io.env)) {
      io.out("rotate is paused (turno rotate resume)");
      return 0;
    }
    const done = await tick(io, deps, memory);
    if (!done) {
      io.out(OFF);
      return 0;
    }
    // One tick to its end: the pause prompts, then the relaunches.
    await done.instructed;
    await memory.queue.drained();
    if (done.decisions.length === 0) io.out("no live session to look at");
    for (const d of done.decisions) io.out(decisionLine(d));
    return 0;
  }
  // A signal stops the ticks. Every rotation that has ended nothing lets go of its claim and leaves its
  // session running; one past `/exit` launches the new session first. A second signal stops at once.
  const stop = memory.stop;
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(Exit.cancelled);
    io.err("turno rotate: stopping; a session already ended is launched first (signal again to stop now)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const pending = new Set<Promise<void>>();
  try {
    while (!stop.signal.aborted) {
      try {
        const done = await tick(io, deps, memory);
        if (done) {
          pending.add(done.instructed);
          void done.instructed.then(() => pending.delete(done.instructed));
        }
      } catch (err) {
        io.err(`turno rotate: ${messageOf(err)}`);
      }
      await deps.wait(TICK_MS, stop.signal);
    }
    await Promise.all(pending);
    await memory.queue.drained();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  process.exit(Exit.ok);
}

const STATUS_JSON = jsonOutput(["enabled", "paused", "sessions", "usage", "claims", "last"]);

/** The highest percent used of a profile's windows now, or null when its usage is unknown. */
function percentOf(u: Usage | undefined, now: number): number | null {
  return u ? Math.max(usedNow(u.fiveHour, now), usedNow(u.week, now)) : null;
}

async function status(args: string[], io: Io, deps: RotateCliDeps): Promise<number> {
  const p = parseFlags(args, JSON_FLAG, 0);
  const env = io.env;
  const config = loadConfig(env);
  const rc = config.rotate;
  const now = secondsOf(deps.now());
  const usage = await usageOf(env, deps, rc, new Map(), now);
  const byProfile = new Map(usage.map((u) => [u.profile, u]));
  const sessions = deps.sessions(env, config).map((s) => ({
    sessionId: s.sessionId,
    name: s.name,
    profile: s.profile,
    status: s.status,
    terminal: s.terminal ?? null,
    percent: percentOf(byProfile.get(s.profile), now),
  }));
  const markers = listMarkers(env);
  const claimList = listClaims(env);
  const claims: Record<string, unknown>[] = claimList.map((c) => ({
    ...c,
    stale: claimIsStale(c, now, rc),
    markers: markers.filter((m) => m.sessionId === c.sessionId).map((m) => m.file),
  }));
  // Markers of a session whose claim is gone: a takeover left them.
  const withClaim = new Set(claimList.map((c) => c.sessionId));
  for (const id of new Set(markers.map((m) => m.sessionId))) {
    if (withClaim.has(id)) continue;
    claims.push({ sessionId: id, stale: false, markers: markers.filter((m) => m.sessionId === id).map((m) => m.file) });
  }
  const last = readLog(env, LAST);
  const value = { enabled: Boolean(rc?.enabled), paused: isPaused(env), sessions, usage, claims, last };
  if (bool(p, "json")) {
    emit(io, p, STATUS_JSON, value);
    return 0;
  }

  io.out(rc?.enabled ? (value.paused ? "rotate: on, paused (turno rotate resume)" : "rotate: on") : OFF);
  io.out("");
  io.out("Sessions");
  if (!sessions.length) io.out("  none");
  for (const s of sessions) {
    const where = s.terminal
      ? s.terminal.kind === "orca"
        ? `orca ${s.terminal.handle}`
        : `tmux ${s.terminal.pane}`
      : "no terminal";
    io.out(`  ${s.name || s.sessionId}  ${s.profile}  ${s.status}  ${s.percent ?? "?"}%  ${where}  ${s.sessionId}`);
  }
  io.out("");
  io.out("Usage");
  if (!usage.length) io.out("  unknown");
  for (const u of usage) {
    const w = (x: Usage["fiveHour"]) => (x ? `${usedNow(x, now)}%` : "?");
    const age = u.updatedAt === null ? "never" : `${Math.round((now - u.updatedAt) / 60)} min ago`;
    const marks = [
      u.loggedIn ? "" : "logged out",
      u.exhaustedUntil && u.exhaustedUntil > now ? "exhausted" : "",
    ].filter(Boolean);
    io.out(
      `  ${u.profile}  5-hour ${w(u.fiveHour)}  weekly ${w(u.week)}  (updated ${age})${marks.length ? `  ${marks.join(", ")}` : ""}`,
    );
  }
  if (claims.length) {
    io.out("");
    io.out("Claims (turno rotate clear <session> removes a failed or stale one)");
    for (const c of claims) {
      const state = typeof c.state === "string" ? (c.stale ? `${c.state}, stale` : c.state) : "no claim";
      const route = typeof c.source === "string" ? `  ${c.source} -> ${c.target}` : "";
      const left = (c.markers as string[]).length ? `  markers: ${(c.markers as string[]).join(", ")}` : "";
      io.out(`  ${c.sessionId}  ${state}${route}${typeof c.note === "string" ? `  (${c.note})` : ""}${left}`);
    }
  }
  if (last.length) {
    io.out("");
    io.out("Last");
    for (const e of last) {
      const { at, event, sessionId, ...rest } = e;
      const detail = Object.entries(rest)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ");
      io.out(
        `  ${new Date(at * 1000).toISOString()}  ${event}${sessionId ? ` ${sessionId}` : ""}${detail ? `  ${detail}` : ""}`,
      );
    }
  }
  return 0;
}

const NOW_SPEC = { to: { type: "string" } } as const;

async function now(args: string[], io: Io, deps: RotateCliDeps): Promise<number> {
  const p = parseFlags(args, NOW_SPEC, 1);
  const id = p.positionals[0];
  if (!id) fail("usage: turno rotate now <session> [--to <profile>]");
  const env = io.env;
  const config = loadConfig(env);
  const rc = config.rotate;
  if (!rc) fail("turno rotate now needs a [rotate] table in config.toml (its prompts and launcher)");
  const to = str(p, "to");
  // One answer per profile for the whole command: `claude auth status` is a process.
  const logins: Logins = new Map();
  if (to !== undefined) {
    if (rc.exclude.includes(to)) fail(`${to} is excluded from rotate (rotate.exclude in config.toml)`);
    if (rc.pool.length && !rc.pool.includes(to)) fail(`${to} is not in the rotate pool (rotate.pool in config.toml)`);
    if (!listProfiles(config, env, "claude").includes(to)) fail(`no Claude Code profile '${to}'`);
    if (exhaustedUntil(to, env, secondsOf(deps.now())) !== undefined)
      fail(`${to} is marked exhausted (turno limit clear ${to})`);
    const value = await deps.loggedIn(to, env);
    logins.set(to, { at: secondsOf(deps.now()), value });
    if (value === false) fail(`${to} is not logged in on this host`);
  }
  const sessions = deps.sessions(env, config);
  const matches = sessions.filter((s) => s.sessionId === id || s.sessionId.startsWith(id));
  const s = matches.find((m) => m.sessionId === id) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!s)
    fail(
      matches.length > 1
        ? `'${id}' names ${matches.length} sessions; give more of the id`
        : `no live session '${id}' that rotate can move (turno rotate status lists them)`,
    );
  if (s.profileUnknown)
    fail(
      `the profile of this session is not known: no launcher record, and its CLAUDE_CONFIG_DIR does not name ${s.profile}`,
    );
  if (rc.exclude.includes(s.profile)) fail(`the session runs under ${s.profile}, which is excluded from rotate`);
  if (to === s.profile) fail(`the session already runs under ${to}`);
  if (to !== undefined && !deps.canResume(env, config, s.sessionId, to))
    fail(`${to} cannot see this conversation (its transcript), so it could not resume it`);
  const driver = deps.driver(s.terminal, rc.terminal, env);
  if (!driver)
    throw new CliError(`no terminal driver for this session (terminal = ${rc.terminal}); it cannot be moved`);

  const t = secondsOf(deps.now());
  const usage = await usageOf(env, deps, rc, logins, t);
  const { handedOut, lastAssigned } = fromAssignments(readAssignments(env, t), t);
  const target =
    to ??
    bestTarget({ now: t, config: rc, usage, handedOut, lastAssigned }, s.profile, (profile) =>
      deps.canResume(env, config, s.sessionId, profile),
    );
  if (!target)
    throw new CliError(
      "no profile in the pool has room for this session and can see its conversation (turno rotate status)",
    );
  const src = usage.find((u) => u.profile === s.profile);
  const five = usedNow(src?.fiveHour ?? null, t);
  const week = usedNow(src?.week ?? null, t);
  const window = week > five ? "week" : "fiveHour";
  const resetsAt = src?.[window]?.resetsAt ?? null;
  // Ctrl-C lets the session run on while nothing is ended yet; once it is, the new session is launched first.
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(Exit.cancelled);
    io.err("turno rotate: stopping; a session already ended is launched first (Ctrl-C again to stop now)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let claim: Claim;
  try {
    claim = await rotateOne(
      {
        kind: "rotate",
        sessionId: s.sessionId,
        source: s.profile,
        target,
        percent: Math.max(five, week),
        window,
        resetIn: resetsAt === null ? 0 : Math.max(0, resetsAt - t),
      },
      s,
      rotationDeps(deps, env, config, rc, s, driver, s.profile, stop.signal),
    );
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (!ownsClaim(claim))
    throw new CliError(
      `a rotation of this session is already in progress or left for a person (state ${claim.state}); turno rotate status`,
    );
  if (claim.state !== "done")
    throw new CliError(
      `the rotation ${claim.state === "failed" ? "failed" : claim.state === "stale" ? "let go of the session" : `stopped at ${claim.state}`}${claim.note ? `: ${claim.note}` : ""}`,
      stop.signal.aborted ? Exit.cancelled : undefined,
    );
  io.out(`${s.sessionId} now runs under ${target}`);
  return 0;
}

async function ready(_args: string[], io: Io): Promise<number> {
  const sid = io.env.CLAUDE_CODE_SESSION_ID;
  if (!sid)
    throw new CliError(
      "CLAUDE_CODE_SESSION_ID is empty; run this from inside the Claude Code session being moved",
      Exit.usage,
    );
  let claim: Claim | undefined;
  try {
    claim = readClaim(io.env, sid);
  } catch (err) {
    throw new CliError(messageOf(err), Exit.usage);
  }
  if (!claim) throw new CliError(`no rotation is waiting for session ${sid}`, Exit.usage);
  if (markReady(io.env, sid) || claim.state === "ready") {
    io.out(`ready: turno ends this session and continues it under ${claim.target}`);
    return 0;
  }
  throw new CliError(`the rotation of session ${sid} is ${claim.state}, not waiting for ready`);
}

async function clear(args: string[], io: Io, deps: RotateCliDeps): Promise<number> {
  const p = parseFlags(args, {}, 1);
  const id = p.positionals[0];
  if (!id) fail("usage: turno rotate clear <session>");
  const env = io.env;
  const rc = loadConfig(env).rotate;
  let claim: Claim | undefined;
  try {
    claim = readClaim(env, id);
  } catch (err) {
    fail(messageOf(err));
  }
  const t = secondsOf(deps.now());
  if (claim && claim.state !== "failed" && claim.state !== "done" && !claimIsStale(claim, t, rc))
    fail(
      `the claim on ${id} is live (${claim.state}, changed ${Math.round((t - claim.updatedAt) / 60)} min ago): a rotation is moving it; it is not cleared`,
    );
  const removed = clearClaim(env, id);
  if (!removed.claim && !removed.markers.length) fail(`no claim or marker for session ${id}`);
  appendLog(env, {
    at: t,
    sessionId: id,
    event: "cleared",
    ...(claim ? { oldState: claim.state } : {}),
    markers: removed.markers.length,
  });
  io.out(
    `cleared ${removed.claim ? `the claim${claim ? ` (${claim.state})` : ""}` : "no claim"}${removed.markers.length ? ` and ${removed.markers.length} marker(s)` : ""} of ${id}`,
  );
  return 0;
}

const SUMMARY = "move live sessions to another account before their limit: watch, status, now, pause, install";

/** The service commands load only when asked for: the watcher and `status` never need them. */
const rotateService = () => import("./rotate-service.js");

/** The command, on the host `deps` describes (tests pass a host in memory). */
export function rotateCommand(deps: RotateCliDeps = hostDeps()): Command {
  return group(
    "rotate",
    SUMMARY,
    {
      watch: {
        summary: "the watcher: every 60 s, move each session near its limit to the profile with the most room",
        synopsis: "[--once]",
        flags: flagsOf(WATCH_SPEC),
        details:
          "--once runs one tick to its end and prints its decisions. Without a [rotate] table in config.toml it says rotate is off and exits 0.\nEach tick types the pause prompts at once; the relaunches then run one at a time while the ticks go on deciding.\nA rotation that ended nothing and cannot go on (a session never idle within ready_timeout, a stop) lets go of its claim: stale, with the reason. A claim with no progress for 30 min (or ready_timeout and 5 min) is marked stale and reported, never resumed. Either way the session may rotate again from the start, with a new pause prompt.\nCtrl-C or SIGTERM stops the ticks: a rotation that has ended nothing lets go of its session, which runs on; one past /exit launches the new session first. A second signal stops at once.\nRotations are recorded in log.jsonl and shown by turno rotate status; no message is sent elsewhere.\nRun as the service turno rotate install sets up, it keeps waiting while rotate is off instead of exiting, and starts working once the [rotate] table is on.",
        run: (a, io) => watch(a, io, deps),
      },
      status: {
        summary: "sessions, usage, claims (failed, stale, leftover markers) and the last log entries",
        synopsis: "[--json]",
        flags: flagsOf(JSON_FLAG),
        json: STATUS_JSON,
        run: (a, io) => status(a, io, deps),
      },
      now: {
        summary: "move one session now, to the profile with the most room or to --to",
        synopsis: "<session> [--to <profile>]",
        args: ["any"],
        flags: flagsOf(NOW_SPEC),
        run: (a, io) => now(a, io, deps),
      },
      ready: {
        summary: "say, from inside the session being moved, that it has paused (the pause prompt runs it)",
        run: (a, io) => ready(a, io),
      },
      pause: {
        summary: "stop moving sessions; the watcher keeps running",
        run: async (a, io) => {
          parseFlags(a, {}, 0);
          setPaused(io.env, true);
          io.out("rotate paused: no session is moved until turno rotate resume");
          return 0;
        },
      },
      resume: {
        summary: "move sessions again after turno rotate pause",
        run: async (a, io) => {
          parseFlags(a, {}, 0);
          setPaused(io.env, false);
          io.out("rotate resumed");
          return 0;
        },
      },
      clear: {
        summary: "remove a failed or stale claim, and its leftover markers, so the session can move again",
        synopsis: "<session>",
        args: ["any"],
        run: (a, io) => clear(a, io, deps),
      },
      install: {
        summary: "run the watcher as a user service: a LaunchAgent on macOS, a systemd user unit on Linux",
        synopsis: "[--dry-run]",
        flags: flagsOf(DRY_RUN),
        details:
          "Writes ~/Library/LaunchAgents/dev.turno.rotate.plist (macOS) or ~/.config/systemd/user/turno-rotate.service (Linux), then loads it: the watcher starts now and at every login, and comes back after a crash.\nThe service copies PATH from this shell, since the terminals and the launcher must be found there.\nA file it replaces is first copied to rotate/backups/<file>.bak-<YYYYMMDDHHMMSS> in turno's state folder (never next to it, where the service manager could load the copy), and the path is printed. The stop timeout is 180 s, so a session already ended is relaunched before the watcher exits; a stop ends the watcher only, never a tmux server it started for a relaunched session.\n--dry-run prints the file and the commands and changes nothing.",
        run: (a, io) => rotateService().then((m) => m.install(a, io)),
      },
      uninstall: {
        summary: "stop the service and remove its file, so the watcher does not start at login",
        synopsis: "[--dry-run]",
        flags: flagsOf(DRY_RUN),
        run: (a, io) => rotateService().then((m) => m.uninstall(a, io)),
      },
    },
    {
      fallback: "status",
      examples: [
        "turno rotate status",
        "turno rotate status --json",
        "turno rotate watch --once  # one tick, with its decisions",
        "turno rotate now 3f2a --to personal",
        "turno rotate ready  # what the pause prompt asks the session to run",
        "turno rotate pause",
        "turno rotate resume",
        "turno rotate install --dry-run  # the service file and the commands, nothing written",
        "turno rotate uninstall",
        "turno rotate clear 3f2a  # after a failed or stale rotation",
      ],
    },
  );
}

export const command = rotateCommand();
