import { type Config, type RotateConfig, loadConfig } from "../../core/config.js";
import { exhaustedUntil } from "../../core/exhausted.js";
import { signalProcess } from "turno-core/process";
import { listProfiles } from "../../core/profiles.js";
import {
  ASSIGN_POINTS,
  type Decision,
  type History,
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
} from "../../core/rotate/sessions.js";
import {
  type Claim,
  type LogEntry,
  appendLog,
  clearClaim,
  isPaused,
  listClaims,
  listMarkers,
  markReady,
  markStale,
  readClaim,
  readLog,
  readSamples,
  setPaused,
  staleAfterSeconds,
  writeSamples,
} from "../../core/rotate/state.js";
import { type TerminalDriver, driverFor } from "../../core/rotate/terminal.js";
import { type LiveSession, liveSessions } from "../../core/sessions.js";
import { JSON_FLAG, bool, flagsOf, parseFlags, str } from "../args.js";
import { Exit } from "../exit.js";
import { group } from "../group.js";
import { CliError, type Command, type Io, fail } from "../io.js";
import { emit, jsonOutput } from "../output.js";
import { limitsData } from "./limit.js";
import { usageSnapshot } from "./usage.js";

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
  /** Usage of each Claude Code profile whose usage is known, or that is known to be logged out. */
  usage(env: NodeJS.ProcessEnv): Promise<Usage[]>;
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

const HOUR = 60 * 60;
/** How many log entries `status` shows. */
const LAST = 20;

/**
 * The real host. Each call makes new caches, kept for the life of the command (the watcher's process):
 * the terminal variables of each process and the first folder of each session.
 */
export function hostDeps(): RotateCliDeps {
  const envs = new Map<string, Record<string, string> | undefined>();
  const firstCwds = new Map<string, string>();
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
    usage: usageOf,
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

/**
 * Usage per Claude Code profile, from `limitsData`. A profile with no snapshot is left out (unknown: never
 * a target, and its sessions skip as "usage unknown"), unless its account is known to be logged out.
 */
async function usageOf(env: NodeJS.ProcessEnv): Promise<Usage[]> {
  const claude = new Set(listProfiles(loadConfig(env), env, "claude"));
  const out: Usage[] = [];
  for (const r of await limitsData(env)) {
    if (!claude.has(r.profile)) continue;
    const loggedOut = r.email === "not logged in";
    if (r.updatedAt === null && !r.fiveHour && !r.week && !loggedOut) continue;
    out.push({
      profile: r.profile,
      fiveHour: r.fiveHour,
      week: r.week,
      updatedAt: r.updatedAt,
      loggedIn: !loggedOut,
      exhaustedUntil: r.exhaustedUntil,
    });
  }
  return out;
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

/** The deps of one rotation: its driver, and the pid and source it is about. */
function rotationDeps(
  deps: RotateCliDeps,
  env: NodeJS.ProcessEnv,
  config: Config,
  rc: RotateConfig,
  s: RotatableSession,
  driver: TerminalDriver,
  source: string,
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
    // The snapshot is read again each time: the source may run out while the session pauses.
    sourceExhausted: () => sourceExhausted(snapshotUsage(env, source), env, source, secondsOf(deps.now())),
    statusOf: (id) => liveFile(deps, env, config, id)?.status,
  };
}

/** What the past rotations in log.jsonl say: per session, and per target in the last hour. */
function fromLog(log: LogEntry[], now: number) {
  const history: History = {};
  const handedOut: Record<string, number> = {};
  const lastAssigned: Record<string, number> = {};
  for (const e of log) {
    if (e.event !== "claimed" || typeof e.sessionId !== "string" || typeof e.target !== "string") continue;
    const past = history[e.sessionId] ?? [];
    past.push(e.at);
    history[e.sessionId] = past;
    if (e.at > now - HOUR) handedOut[e.target] = (handedOut[e.target] ?? 0) + ASSIGN_POINTS;
    lastAssigned[e.target] = Math.max(lastAssigned[e.target] ?? 0, e.at);
  }
  return { history, handedOut, lastAssigned };
}

/** A claim holds its session when it failed (left for a person), or is not done and changed recently. */
function holds(c: Claim, now: number, rc: RotateConfig): boolean {
  return c.state === "failed" || (c.state !== "done" && now - c.updatedAt < staleAfterSeconds(rc));
}

/** Past the threshold without a change, and not finished: nobody moves it any more. */
function isStale(c: Claim, now: number, rc: RotateConfig): boolean {
  return c.state === "stale" || (!["done", "failed"].includes(c.state) && now - c.updatedAt >= staleAfterSeconds(rc));
}

/** What the watcher remembers between ticks. */
export interface WatchMemory {
  /** The last decision logged per session, so an unchanged one is not logged again. */
  decisions: Map<string, string>;
}

/** The decision as the log says it, and the key that tells whether it changed. */
function decisionEntry(d: Decision): { key: string; entry: Record<string, unknown> } {
  const entry: Record<string, unknown> =
    d.kind === "skip"
      ? { kind: d.kind, reason: d.reason }
      : d.kind === "no-target"
        ? { kind: d.kind, source: d.source }
        : { kind: d.kind, source: d.source, target: d.target, percent: d.percent, window: d.window };
  return { key: JSON.stringify(entry), entry };
}

/**
 * One tick of the watcher: samples, stale claims, the decision, then the rotations. Returns the decisions,
 * for `--once` to print. Does nothing while paused or with rotate off.
 */
export async function tick(io: Io, deps: RotateCliDeps, memory: WatchMemory): Promise<Decision[] | undefined> {
  const env = io.env;
  const config = loadConfig(env);
  const rc = config.rotate;
  if (!rc?.enabled || isPaused(env)) return undefined;
  const now = secondsOf(deps.now());

  // 1. Usage, and a sample of each profile whose snapshot changed (its time is the snapshot's).
  const usage = await deps.usage(env);
  const samples = readSamples(env).filter((s) => s.at > now - HOUR);
  for (const u of usage) {
    if (u.updatedAt === null || u.updatedAt <= now - HOUR) continue;
    if (samples.some((s) => s.profile === u.profile && s.at === u.updatedAt)) continue;
    samples.push({
      profile: u.profile,
      at: u.updatedAt,
      fiveHour: u.fiveHour?.used ?? null,
      week: u.week?.used ?? null,
    });
  }
  writeSamples(env, samples);

  // 2. Claims: a claim past the threshold is marked stale once, logged and left for a person.
  const claimed = new Set<string>();
  for (const c of listClaims(env)) {
    if (c.state !== "stale" && isStale(c, now, rc) && markStale(env, c)) {
      appendLog(env, { at: now, sessionId: c.sessionId, event: "stale", oldState: c.state, startedAt: c.startedAt });
      continue;
    }
    if (holds(c, now, rc)) claimed.add(c.sessionId);
  }

  // 3. The decision, over the sessions rotate can type into.
  const sessions = deps.sessions(env, config);
  const drivers = new Map<string, TerminalDriver>();
  const decisions: Decision[] = [];
  for (const s of sessions) {
    const driver = deps.driver(s.terminal, rc.terminal, env);
    if (driver) drivers.set(s.sessionId, driver);
    else decisions.push({ kind: "skip", sessionId: s.sessionId, reason: "no terminal driver" });
  }
  const { history, handedOut, lastAssigned } = fromLog(readLog(env), now);
  decisions.push(
    ...decide({
      now,
      config: rc,
      sessions: sessions.filter((s) => drivers.has(s.sessionId)),
      usage,
      samples,
      history,
      claimed,
      handedOut,
      lastAssigned,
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

  // 4. Every pause prompt of the tick at once, so all sessions pause while quota remains; then the
  // relaunches one at a time, in the order of the decisions.
  const bySession = new Map(sessions.map((s) => [s.sessionId, s]));
  const moves = decisions.flatMap((d) => {
    const s = bySession.get(d.sessionId);
    const driver = drivers.get(d.sessionId);
    return d.kind === "rotate" && s && driver
      ? [{ d, s, deps: rotationDeps(deps, env, config, rc, s, driver, d.source) }]
      : [];
  });
  const instructed = await Promise.allSettled(moves.map((m) => instruct(m.d, m.s, m.deps)));
  for (const [i, r] of instructed.entries()) {
    const m = moves[i]!;
    if (r.status === "rejected") {
      appendLog(env, {
        at: secondsOf(deps.now()),
        sessionId: m.d.sessionId,
        event: "error",
        note: messageOf(r.reason),
      });
      continue;
    }
    if (!ownsClaim(r.value) || r.value.state !== "instructed") continue;
    try {
      await finish(r.value, m.s, m.deps);
    } catch (err) {
      appendLog(env, { at: secondsOf(deps.now()), sessionId: m.d.sessionId, event: "error", note: messageOf(err) });
    }
  }
  return decisions;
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
  if (!loadConfig(io.env).rotate?.enabled) {
    io.out(OFF);
    return 0;
  }
  const memory: WatchMemory = { decisions: new Map() };
  if (bool(p, "once")) {
    if (isPaused(io.env)) {
      io.out("rotate is paused (turno rotate resume)");
      return 0;
    }
    const decisions = await tick(io, deps, memory);
    if (!decisions) io.out(OFF);
    else if (decisions.length === 0) io.out("no live session to look at");
    else for (const d of decisions) io.out(decisionLine(d));
    return 0;
  }
  // A signal stops the loop between ticks: a rotation in progress runs to its end. A second one stops at once.
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(Exit.cancelled);
    io.err("turno rotate: stopping after the rotations in progress (signal again to stop now)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    while (!stop.signal.aborted) {
      try {
        await tick(io, deps, memory);
      } catch (err) {
        io.err(`turno rotate: ${messageOf(err)}`);
      }
      await deps.wait(TICK_MS, stop.signal);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return 0;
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
  const usage = await deps.usage(env);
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
  const stalePast = rc ? staleAfterSeconds(rc) : 30 * 60;
  const claimList = listClaims(env);
  const claims: Record<string, unknown>[] = claimList.map((c) => ({
    ...c,
    stale: c.state === "stale" || (!["done", "failed"].includes(c.state) && now - c.updatedAt >= stalePast),
    markers: markers.filter((m) => m.sessionId === c.sessionId).map((m) => m.file),
  }));
  // Markers of a session whose claim is gone: a takeover left them.
  const withClaim = new Set(claimList.map((c) => c.sessionId));
  for (const id of new Set(markers.map((m) => m.sessionId))) {
    if (withClaim.has(id)) continue;
    claims.push({ sessionId: id, stale: false, markers: markers.filter((m) => m.sessionId === id).map((m) => m.file) });
  }
  const last = readLog(env).slice(-LAST);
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
  if (to !== undefined) {
    if (rc.exclude.includes(to)) fail(`${to} is excluded from rotate (rotate.exclude in config.toml)`);
    if (rc.pool.length && !rc.pool.includes(to)) fail(`${to} is not in the rotate pool (rotate.pool in config.toml)`);
    if (!listProfiles(config, env, "claude").includes(to)) fail(`no Claude Code profile '${to}'`);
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
  if (rc.exclude.includes(s.profile)) fail(`the session runs under ${s.profile}, which is excluded from rotate`);
  if (to === s.profile) fail(`the session already runs under ${to}`);
  const driver = deps.driver(s.terminal, rc.terminal, env);
  if (!driver)
    throw new CliError(`no terminal driver for this session (terminal = ${rc.terminal}); it cannot be moved`);

  const t = secondsOf(deps.now());
  const usage = await deps.usage(env);
  const { handedOut, lastAssigned } = fromLog(readLog(env), t);
  const target = to ?? bestTarget({ now: t, config: rc, usage, handedOut, lastAssigned }, s.profile);
  if (!target) throw new CliError("no profile in the pool has room for this session (turno rotate status)");
  const src = usage.find((u) => u.profile === s.profile);
  const five = usedNow(src?.fiveHour ?? null, t);
  const week = usedNow(src?.week ?? null, t);
  const window = week > five ? "week" : "fiveHour";
  const resetsAt = src?.[window]?.resetsAt ?? null;
  const claim = await rotateOne(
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
    rotationDeps(deps, env, config, rc, s, driver, s.profile),
  );
  if (!ownsClaim(claim))
    throw new CliError(
      `a rotation of this session is already in progress or left for a person (state ${claim.state}); turno rotate status`,
    );
  if (claim.state !== "done")
    throw new CliError(
      `the rotation ${claim.state === "failed" ? "failed" : `stopped at ${claim.state}`}${claim.note ? `: ${claim.note}` : ""}`,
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
  if (claim && !["failed", "done", "stale"].includes(claim.state)) {
    const age = t - claim.updatedAt;
    if (age < (rc ? staleAfterSeconds(rc) : 30 * 60))
      fail(
        `the claim on ${id} is live (${claim.state}, changed ${Math.round(age / 60)} min ago): a rotation is moving it; it is not cleared`,
      );
  }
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

const SUMMARY = "move live sessions to another account before their limit: watch, status, now, pause";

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
          "--once runs one tick and prints its decisions. Without a [rotate] table in config.toml it says rotate is off and exits 0.\nCtrl-C or SIGTERM stops it between ticks: a rotation in progress runs to its end; a second signal stops at once.\nRotations are recorded in log.jsonl and shown by turno rotate status; no message is sent elsewhere.",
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
        "turno rotate clear 3f2a  # after a failed or stale rotation",
      ],
    },
  );
}

export const command = rotateCommand();
