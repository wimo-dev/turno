import type { RotateConfig } from "../config.js";
import { quoteSh } from "../shquote.js";
import type { Decision } from "./decide.js";
import type { RotatableSession } from "./sessions.js";
import {
  type Claim,
  appendLog,
  createClaim,
  readClaim,
  replaceClaim,
  staleAfterSeconds,
  takeOverClaim,
  touchClaim,
  writeClaim,
} from "./state.js";
import type { TerminalDriver } from "./terminal.js";

/**
 * One rotation, from the pause prompt to the new session: claim the session, wait until it is idle,
 * type the pause prompt (`instruct`); then wait for `turno rotate ready`, end the old process, launch
 * the same conversation under the target profile and check that it runs (`finish`). Every state change
 * is written to the claim and appended to log.jsonl. Nothing here is retried: a step that may or may
 * not have happened is recorded, never done twice. A rotation that has ended nothing lets go of its
 * claim (state stale, with a note) when it cannot go on, so a later tick may move the session again;
 * once the old process is ended, a failure holds the claim for a person, with the line that continues
 * the conversation by hand.
 */

/** How often the watcher looks again; the wait for an idle session checks this often. */
export const TICK_MS = 60_000;
/** How often the claim is read while waiting for `turno rotate ready`. */
const READY_POLL_MS = 5_000;
/** After `/exit`, how long the old process gets before SIGTERM, then before SIGKILL, then to be gone. */
const EXIT_GRACE_MS = 20_000;
const TERM_GRACE_MS = 10_000;
const KILL_GRACE_MS = 5_000;
const PID_POLL_MS = 1_000;
/** Before `/exit`, how long the session gets to finish its turn and turn idle, and how often it is checked. */
const IDLE_GRACE_MS = 20_000;
const IDLE_POLL_MS = 2_000;
/** The new session must show up within this long: resuming a long transcript on a loaded host is slow. */
const VERIFY_MS = 120_000;
/** A wait that a stop may cut short looks at the stop at least this often. */
const STOP_POLL_MS = 5_000;
const VERIFY_POLL_MS = 5_000;

export interface RotateDeps {
  env: NodeJS.ProcessEnv;
  config: RotateConfig;
  driver: TerminalDriver;
  /** Epoch milliseconds. */
  now(): number;
  sleep(ms: number): Promise<void>;
  pidAlive(pid: number): boolean;
  signal(pid: number, sig: NodeJS.Signals): void;
  /** The running session with this id, and the profile it runs under. */
  findSession(sessionId: string): { pid: number; profile: string } | undefined;
  /**
   * A live process whose session file names this conversation, unless its start proves the pid now
   * belongs to a later process: the check before a launch, which must never overlook a running copy.
   */
  anyCopy(sessionId: string): number | undefined;
  /** The source profile has reached its limit: waiting for the pause is pointless. */
  sourceExhausted(): boolean;
  /** The session's status now, from its session file; only "idle" is safe to type into. */
  statusOf(sessionId: string): string | undefined;
  /** Told once this process has taken a claim, before it waits for anything. */
  onClaimed?(claim: Claim): void;
  /**
   * The [rotate] table as config.toml says now, read when a relaunch starts: a claim may wait hours in
   * the queue. Undefined (or none given) keeps `config`.
   */
  freshConfig?(): RotateConfig | undefined;
  /**
   * Aborted when the watcher, or `turno rotate now`, is told to stop. A rotation that has ended nothing
   * lets go of its claim at once; one past `/exit` launches the new session and skips the check.
   */
  stop?: AbortSignal;
}

type RotateDecision = Extract<Decision, { kind: "rotate" }>;

/**
 * Claims this process took. `finish` acts only on one of them: a claim read from disk may belong to
 * another rotation of the same session (the watcher and `turno rotate now`), and finishing it twice would
 * run two copies of the conversation.
 */
const taken = new WeakSet<Claim>();

/**
 * The claims this process is moving and has not finished (session id to `startedAt`). Each wait refreshes
 * them all, so a claim stays fresh while it waits for `finish`, behind other sessions, as long as its
 * owner runs.
 */
const moving = new Map<string, number>();
/** When each set of deps (one per watcher or command) last refreshed its claims. */
const lastBeat = new WeakMap<RotateDeps, number>();
/** At most one heartbeat a minute. */
const HEARTBEAT_MS = 60_000;

/** Set `updatedAt` of every claim this process is moving, at most once a minute. */
function heartbeat(deps: RotateDeps): void {
  const now = deps.now();
  const last = lastBeat.get(deps);
  if (last !== undefined && now - last < HEARTBEAT_MS) return;
  lastBeat.set(deps, now);
  for (const [sessionId, startedAt] of moving) {
    try {
      touchClaim(deps.env, sessionId, startedAt, seconds(now));
    } catch {
      // best effort: the next heartbeat, or the next state change, writes it
    }
  }
}

const FINAL: ReadonlySet<Claim["state"]> = new Set(["done", "failed", "stale"]);

/** Whether `claim` was taken by `instruct` in this process (and so may be passed to `finish`). */
export function ownsClaim(claim: Claim): boolean {
  return taken.has(claim);
}

const seconds = (ms: number) => Math.floor(ms / 1000);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const withNote = (claim: Claim, text: string) => (claim.note ? `${claim.note}; ${text}` : text);

/** "33m", "2h06m", "5d 18h". */
function inWords(secs: number): string {
  const d = Math.max(0, Math.floor(secs));
  const h = Math.floor(d / 3600);
  const m = Math.floor((d % 3600) / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** Fill `{target}`, `{source}`, `{percent}`, `{reset_in}` and `{session}`; other braces stay as written. */
export function renderPrompt(
  template: string,
  vars: { target: string; source: string; percent: number; resetIn: string; session: string },
): string {
  const values: Record<string, string> = {
    target: vars.target,
    source: vars.source,
    percent: String(Math.floor(vars.percent)),
    reset_in: vars.resetIn,
    session: vars.session,
  };
  return template.replace(/\{(target|source|percent|reset_in|session)\}/g, (_, key: string) => values[key] ?? "");
}

/** A word the shell reads as itself; anything else is quoted. */
const bare = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : quoteSh(word));

/** The line that continues a conversation under another profile: `cd <cwd> && <launcher> <target> --resume <id> <prompt>`. */
export function launchCommand(
  launcher: string,
  target: string,
  sessionId: string,
  cwd: string,
  prompt: string,
): string {
  return `cd ${quoteSh(cwd)} && ${bare(launcher)} ${bare(target)} --resume ${bare(sessionId)} ${quoteSh(prompt)}`;
}

/** Move a claim to its next state: written to disk and to the log (as `event`, by default the state). */
function step(claim: Claim, patch: Partial<Claim>, deps: RotateDeps, event?: string): Claim {
  const next: Claim = { ...claim, ...patch, updatedAt: seconds(deps.now()) };
  writeClaim(deps.env, next);
  taken.add(next);
  if (FINAL.has(next.state)) moving.delete(next.sessionId);
  appendLog(deps.env, {
    at: next.updatedAt,
    sessionId: next.sessionId,
    event: event ?? next.state,
    source: next.source,
    target: next.target,
    ...(patch.note ? { note: patch.note } : {}),
    ...(patch.newTerminal ? { newTerminal: patch.newTerminal } : {}),
  });
  return next;
}

/** The rotation ended something and cannot go on: the claim holds the session until a person clears it. */
const fail = (claim: Claim, text: string, deps: RotateDeps) =>
  step(claim, { state: "failed", note: withNote(claim, text) }, deps);

/**
 * Let go of a claim: stale, with the note, so the session holds nothing and a later tick may move it
 * again from the start, within the caps. Logged as `stale`, or as `event`.
 */
const release = (claim: Claim, text: string, deps: RotateDeps, event?: string) =>
  step(claim, { state: "stale", note: withNote(claim, text) }, deps, event);

const STOPPED = "stopped";

/** A claim this rotation no longer owns: nothing is written, and it is no longer kept fresh. */
function disown(claim: Claim): Claim {
  moving.delete(claim.sessionId);
  return { ...claim, state: "stale", note: withNote(claim, "the claim was marked stale meanwhile; nothing was ended") };
}

/**
 * Check `done` now and every `everyMs` until it holds (true) or `deadlineMs` passes (false). An
 * `abortable` wait also ends (false) once `deps.stop` aborts, noticed within STOP_POLL_MS.
 */
async function waitFor(
  deps: RotateDeps,
  deadlineMs: number,
  everyMs: number,
  done: () => boolean,
  abortable = false,
): Promise<boolean> {
  const stop = abortable ? deps.stop : undefined;
  let next = deps.now();
  for (;;) {
    if (stop?.aborted) return false;
    const now = deps.now();
    if (now >= next || now >= deadlineMs) {
      if (done()) return true;
      next = now + everyMs;
    }
    const left = deadlineMs - now;
    if (left <= 0) return false;
    heartbeat(deps);
    await deps.sleep(Math.min(next - now, left, stop ? STOP_POLL_MS : Number.POSITIVE_INFINITY));
  }
}

/** Whether a claim keeps a new rotation off its session: failed (left for a person), or recent and not let go. */
function holdsSession(claim: Claim, now: number, config: RotateConfig): boolean {
  if (claim.state === "failed") return true;
  return claim.state !== "stale" && now - claim.updatedAt < staleAfterSeconds(config);
}

/**
 * Why the move may no longer happen under this [rotate] table (the source or the target excluded, the
 * target out of the pool), or undefined when it may.
 */
function moveBarred(config: RotateConfig, claim: Claim): string | undefined {
  if (config.exclude.includes(claim.source)) return `${claim.source} is excluded now`;
  if (config.exclude.includes(claim.target)) return `${claim.target} is excluded now`;
  if (config.pool.length && !config.pool.includes(claim.target)) return `${claim.target} is no longer in the pool`;
  return undefined;
}

/**
 * Whether the claim on disk is still this rotation's: begun at the same time and not marked stale by a
 * tick. One that is not is someone else's to move now, and this rotation stops without a write.
 */
function stillOwned(claim: Claim, deps: RotateDeps): boolean {
  const now = readClaim(deps.env, claim.sessionId);
  return now?.startedAt === claim.startedAt && now.state !== "stale";
}

/** The placeholders of both prompts, for this claim, now. */
function promptVars(claim: Claim, deps: RotateDeps) {
  const now = seconds(deps.now());
  return {
    target: claim.target,
    source: claim.source,
    percent: claim.percent ?? 0,
    resetIn: inWords((claim.resetsAt ?? now) - now),
    session: claim.sessionId,
  };
}

/**
 * Claim the session, wait until it is idle, and type the pause prompt. Ends in state "instructed" (also
 * when the prompt may not have arrived, or the source ran out first and none was typed: the ready wait
 * tells), "stale" with a note when it let go (never idle, or stopped), or "failed". A claim that already
 * holds the session (recent, or failed and left for a person) is returned unchanged, and nothing else
 * happens.
 */
export async function instruct(d: RotateDecision, s: RotatableSession, deps: RotateDeps): Promise<Claim> {
  try {
    return await instructSteps(d, s, deps);
  } catch (err) {
    // A rotation that broke off is never kept fresh: once stale, it is reported and replaced.
    moving.delete(d.sessionId);
    throw err;
  }
}

async function instructSteps(d: RotateDecision, s: RotatableSession, deps: RotateDeps): Promise<Claim> {
  const { env, config } = deps;
  const now = seconds(deps.now());
  const held = readClaim(env, d.sessionId);
  if (held && holdsSession(held, now, config)) return held;

  const fresh: Claim = {
    version: 1,
    sessionId: d.sessionId,
    source: d.source,
    target: d.target,
    state: "claimed",
    startedAt: now,
    updatedAt: now,
    ...(s.terminal ? { terminal: s.terminal } : {}),
    percent: d.percent,
    resetsAt: now + d.resetIn,
  };
  // A claim nobody moves (done, or let go) is replaced as it is; one that went stale while it moved is
  // taken over through a marker, since its owner may still be at work.
  const quiet = held?.state === "done" || held?.state === "stale";
  const took = !held
    ? createClaim(env, fresh)
    : quiet
      ? replaceClaim(env, held, fresh)
      : takeOverClaim(env, held, fresh);
  if (!took) {
    // Another rotation took it a moment ago, or a claim is there that cannot be read: leave it be.
    return (
      readClaim(env, d.sessionId) ?? { ...fresh, state: "failed", note: "the session has a claim turno cannot read" }
    );
  }
  taken.add(fresh);
  moving.set(fresh.sessionId, fresh.startedAt);
  if (held && held.state !== "done")
    appendLog(env, {
      at: now,
      sessionId: d.sessionId,
      event: "stale-replaced",
      oldState: held.state,
      oldStartedAt: held.startedAt,
    });
  appendLog(env, { at: now, sessionId: d.sessionId, event: "claimed", source: d.source, target: d.target });
  deps.onClaimed?.(fresh);
  let claim = fresh;

  const ref = s.terminal;
  if (!ref) return fail(claim, "no terminal is known for this session", deps);

  // Typing into a session that shows a dialog or a picker would answer it: wait for idle, within
  // ready_timeout. A source that runs out meanwhile ends the wait: the session can do no more turns.
  const deadline = claim.startedAt * 1000 + config.readyTimeoutMs;
  let exhausted = false;
  const settled = await waitFor(
    deps,
    deadline,
    TICK_MS,
    () => {
      if (deps.statusOf(d.sessionId) === "idle") return true;
      exhausted = deps.sourceExhausted();
      return exhausted;
    },
    true,
  );
  if (!settled) {
    if (deps.stop?.aborted) return release(claim, "stopped before the pause prompt", deps, STOPPED);
    // A busy session reaches its limit, stops its turn and turns idle: a later tick moves it then.
    return release(claim, `never idle within ${inWords(config.readyTimeoutMs / 1000)}`, deps);
  }
  if (exhausted)
    return step(
      claim,
      { state: "instructed", note: "the source ran out before the session was idle: no pause prompt" },
      deps,
    );

  // Instructed before typing, so a session that answers at once finds the claim ready to take its answer.
  claim = step(claim, { state: "instructed" }, deps);
  try {
    await deps.driver.send(ref, renderPrompt(config.pausePrompt, promptVars(claim, deps)));
  } catch (err) {
    // The session may or may not have it: typing it again could pause it twice. The ready wait tells; the
    // note reaches the claim with its next state (a ready the session writes meanwhile is kept).
    const note = `the pause prompt may not have arrived: ${messageOf(err)}`;
    appendLog(env, { at: seconds(deps.now()), sessionId: claim.sessionId, event: "note", note });
    claim = { ...claim, note: withNote(claim, note) };
    taken.add(claim);
  }
  return claim;
}

/**
 * Wait for `turno rotate ready` (or the source running out, or ready_timeout from the pause prompt), end
 * the old process, launch the conversation under the target, and check it runs. Acts only on an
 * instructed claim that `instruct` took in this process; any other is returned unchanged.
 */
export async function finish(claim: Claim, s: RotatableSession, deps: RotateDeps): Promise<Claim> {
  if (!taken.has(claim) || claim.state !== "instructed") return claim;
  try {
    return await finishSteps(claim, s, deps);
  } catch (err) {
    moving.delete(claim.sessionId);
    throw err;
  }
}

async function finishSteps(claim: Claim, s: RotatableSession, deps: RotateDeps): Promise<Claim> {
  // It may have waited its turn behind other sessions: fresh again before anything else.
  heartbeat(deps);
  const { env, config } = deps;
  const ref = claim.terminal;
  if (!ref) return fail(claim, "no terminal is known for this session", deps);

  // Marked stale while it waited (its owner was away past the threshold): no longer this rotation's.
  if (!stillOwned(claim, deps)) return disown(claim);

  // config.toml may have changed while the claim waited its turn: the move must still be allowed.
  let now: RotateConfig | undefined;
  try {
    now = deps.freshConfig?.();
  } catch {
    // a config.toml that cannot be read now: the one the rotation started with stands
  }
  const barred = now && moveBarred(now, claim);
  if (barred) return release(claim, `${barred}; nothing was ended`, deps);

  // 1. The pause: the session gets the whole ready_timeout from the prompt, however long it took to be idle.
  let confirmed = false;
  let reason = "ready_timeout passed";
  await waitFor(
    deps,
    claim.updatedAt * 1000 + config.readyTimeoutMs,
    READY_POLL_MS,
    () => {
      if (readClaim(env, claim.sessionId)?.state === "ready") {
        confirmed = true;
        return true;
      }
      if (deps.sourceExhausted()) {
        reason = "the source account ran out";
        return true;
      }
      return false;
    },
    true,
  );
  const stopped = "the watcher stopped before the old session was ended; it runs on";
  if (deps.stop?.aborted) return release(claim, stopped, deps, STOPPED);
  if (!stillOwned(claim, deps)) return disown(claim);
  if (confirmed) claim = { ...claim, state: "ready" };
  else {
    // The transcript is on disk: the new session reads it even without a resume note.
    appendLog(env, {
      at: seconds(deps.now()),
      sessionId: claim.sessionId,
      event: "not-confirmed",
      reason,
    });
    claim = { ...claim, note: withNote(claim, `pause not confirmed: ${reason}`) };
  }

  // 2. The old process: /exit, then SIGTERM, then SIGKILL. Nothing starts while it lives. The pid is read
  // again: a conversation that another process runs now is not this terminal's to end.
  const found = deps.findSession(claim.sessionId);
  if (found && found.pid !== s.pid)
    return fail(claim, `the conversation moved to process ${found.pid}; nothing was ended`, deps);
  const pid = s.pid;
  // The terminal must answer before anything ends: once the old process is gone, a terminal that cannot
  // be asked leaves nowhere to launch.
  try {
    await deps.driver.alive(ref);
  } catch (err) {
    return fail(claim, `could not ask the terminal (${messageOf(err)}); nothing was ended, the session runs on`, deps);
  }
  const gone = (ms: number) => waitFor(deps, deps.now() + ms, PID_POLL_MS, () => !deps.pidAlive(pid));
  const kill = (sig: NodeJS.Signals) => {
    try {
      deps.signal(pid, sig);
    } catch {
      // it ended in between
    }
  };
  if (deps.pidAlive(pid)) {
    // Typed only into an idle session: Enter on a dialog or a picker (a permission, the usage limit) would answer it.
    // `turno rotate ready` runs inside the pause turn, so the session gets a moment to finish that turn first.
    // A process that ends by itself meanwhile gets nothing: its terminal now runs a shell.
    let ended = false;
    await waitFor(
      deps,
      deps.now() + IDLE_GRACE_MS,
      IDLE_POLL_MS,
      () => {
        ended = !deps.pidAlive(pid);
        return ended || deps.statusOf(claim.sessionId) === "idle";
      },
      true,
    );
    // The last moment a stop leaves the session running; past it, the stop waits for the launch.
    if (deps.stop?.aborted) {
      ended = !deps.pidAlive(pid);
      if (!ended) return release(claim, stopped, deps, STOPPED);
    }
    if (!ended && deps.statusOf(claim.sessionId) === "idle") {
      try {
        await deps.driver.send(ref, "/exit", { waitSubmit: false });
      } catch (err) {
        // May have arrived: not typed again; the signals below end the process either way.
        claim = { ...claim, note: withNote(claim, `/exit may not have arrived: ${messageOf(err)}`) };
      }
      ended = await gone(EXIT_GRACE_MS);
    }
    if (!ended) {
      kill("SIGTERM");
      ended = await gone(TERM_GRACE_MS);
    }
    if (!ended) {
      kill("SIGKILL");
      ended = await gone(KILL_GRACE_MS);
    }
    if (!ended) return fail(claim, `process ${pid} still runs after SIGKILL; nothing was launched`, deps);
  }
  // From here on, a failure (or a kill of the watcher) leaves the conversation stopped: the ended claim
  // already says how to continue it by hand, and every later note keeps it.
  const command = launchCommand(
    config.launcher,
    claim.target,
    claim.sessionId,
    s.firstCwd,
    renderPrompt(config.resumePrompt, promptVars(claim, deps)),
  );
  const before = claim.note;
  claim = step(claim, { state: "ended", note: withNote(claim, `to continue it by hand: ${command}`) }, deps);

  // Nothing may run this conversation when the new one starts: two copies would write the same transcript.
  const other = deps.anyCopy(claim.sessionId);
  if (other !== undefined) return fail(claim, `process ${other} runs this conversation; nothing was launched`, deps);

  // 3. The launch: in the same terminal when it survived, else in a new one in the same folder. A terminal
  // that does not answer is asked once more, unless a stop is waiting.
  let open: boolean | undefined;
  let why = "";
  for (let tries = 0; open === undefined && tries < (deps.stop?.aborted ? 1 : 2); tries++) {
    try {
      open = await deps.driver.alive(ref);
    } catch (err) {
      why = messageOf(err);
    }
  }
  if (open === undefined)
    // A new terminal next to one that still runs a shell could start a second copy later.
    return fail(claim, `could not tell whether the terminal is still open (${why}); nothing was launched`, deps);
  const launched: Partial<Claim> = { state: "launched" };
  try {
    if (open) await deps.driver.send(ref, command, { waitSubmit: false });
    else launched.newTerminal = await deps.driver.create(s.firstCwd, s.name || s.sessionId, command, claim.sessionId);
  } catch (err) {
    // May have happened: not tried again; the check below tells.
    launched.note = withNote(claim, `the launch may not have happened: ${messageOf(err)}`);
  }
  claim = step(claim, launched, deps);

  // 4. The check: the conversation runs under the target. No retry: a failure is left for a person. A stop
  // skips the wait: the claim is let go, and the next watcher sees the session wherever it runs.
  const runs = () => deps.findSession(claim.sessionId)?.profile === claim.target;
  // Done: the by-hand line is no longer needed.
  const done = () => step({ ...claim, note: launched.note ? claim.note : before }, { state: "done" }, deps);
  if (await waitFor(deps, deps.now() + VERIFY_MS, VERIFY_POLL_MS, runs, true)) return done();
  if (deps.stop?.aborted)
    return runs() ? done() : release(claim, "the watcher stopped before it saw the new session", deps, STOPPED);
  return fail(
    claim,
    `no session ${claim.sessionId} under ${claim.target} within ${VERIFY_MS / 1000} s; left for a person`,
    deps,
  );
}

/** One rotation end to end (`turno rotate now`): `instruct`, then `finish` when the pause prompt went out. */
export async function rotateOne(d: RotateDecision, s: RotatableSession, deps: RotateDeps): Promise<Claim> {
  const claim = await instruct(d, s, deps);
  return taken.has(claim) && claim.state === "instructed" ? finish(claim, s, deps) : claim;
}
