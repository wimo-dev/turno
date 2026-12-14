import type { RotateConfig } from "../config.js";
import { quoteSh } from "../shquote.js";
import type { Decision } from "./decide.js";
import type { RotatableSession } from "./sessions.js";
import {
  type Claim,
  appendLog,
  createClaim,
  readClaim,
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
 * not have happened is recorded, never done twice.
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
/** The new session must show up within this long. */
const VERIFY_MS = 60_000;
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
  /** The source profile has reached its limit: waiting for the pause is pointless. */
  sourceExhausted(): boolean;
  /** The session's status now, from its session file; only "idle" is safe to type into. */
  statusOf(sessionId: string): string | undefined;
  /** Told once this process has taken a claim, before it waits for anything. */
  onClaimed?(claim: Claim): void;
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

/** Move a claim to its next state: written to disk and to the log. */
function step(claim: Claim, patch: Partial<Claim>, deps: RotateDeps): Claim {
  const next: Claim = { ...claim, ...patch, updatedAt: seconds(deps.now()) };
  writeClaim(deps.env, next);
  taken.add(next);
  if (FINAL.has(next.state)) moving.delete(next.sessionId);
  appendLog(deps.env, {
    at: next.updatedAt,
    sessionId: next.sessionId,
    event: next.state,
    source: next.source,
    target: next.target,
    ...(patch.note ? { note: patch.note } : {}),
    ...(patch.newTerminal ? { newTerminal: patch.newTerminal } : {}),
  });
  return next;
}

const fail = (claim: Claim, text: string, deps: RotateDeps) =>
  step(claim, { state: "failed", note: withNote(claim, text) }, deps);

/** Check `done` now and every `everyMs` until it holds (true) or `deadlineMs` passes (false). */
async function waitFor(deps: RotateDeps, deadlineMs: number, everyMs: number, done: () => boolean): Promise<boolean> {
  for (;;) {
    if (done()) return true;
    const left = deadlineMs - deps.now();
    if (left <= 0) return false;
    heartbeat(deps);
    await deps.sleep(Math.min(everyMs, left));
  }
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
 * Claim the session, wait until it is idle, and type the pause prompt. Ends in state "instructed", or
 * "failed" with a note. A claim that already holds the session (fresh, or failed and left for a person)
 * is returned unchanged, and nothing else happens.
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
  if (held && (held.state === "failed" || now - held.updatedAt < staleAfterSeconds(config))) return held;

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
  if (!(held ? takeOverClaim(env, held, fresh) : createClaim(env, fresh))) {
    // Another rotation took it a moment ago, or a claim is there that cannot be read: leave it be.
    return (
      readClaim(env, d.sessionId) ?? { ...fresh, state: "failed", note: "the session has a claim turno cannot read" }
    );
  }
  taken.add(fresh);
  moving.set(fresh.sessionId, fresh.startedAt);
  if (held)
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

  // Typing into a session that shows a dialog or a picker would answer it: wait for idle, within ready_timeout.
  const deadline = claim.startedAt * 1000 + config.readyTimeoutMs;
  const idle = await waitFor(deps, deadline, TICK_MS, () => deps.statusOf(d.sessionId) === "idle");
  if (!idle) return fail(claim, `the session was not idle within ${inWords(config.readyTimeoutMs / 1000)}`, deps);

  // Instructed before typing, so a session that answers at once finds the claim ready to take its answer.
  claim = step(claim, { state: "instructed" }, deps);
  try {
    await deps.driver.send(ref, renderPrompt(config.pausePrompt, promptVars(claim, deps)));
  } catch (err) {
    // The session may or may not have it: typing it again could pause it twice.
    return fail(claim, `the pause prompt may not have arrived: ${messageOf(err)}`, deps);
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

  // 1. The pause: the session gets the whole ready_timeout from the prompt, however long it took to be idle.
  let confirmed = false;
  let reason = "ready_timeout passed";
  await waitFor(deps, claim.updatedAt * 1000 + config.readyTimeoutMs, READY_POLL_MS, () => {
    if (readClaim(env, claim.sessionId)?.state === "ready") {
      confirmed = true;
      return true;
    }
    if (deps.sourceExhausted()) {
      reason = "the source account ran out";
      return true;
    }
    return false;
  });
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
  // again: the one in `s` is from when the session was listed.
  const pid = deps.findSession(claim.sessionId)?.pid ?? s.pid;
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
    await waitFor(deps, deps.now() + IDLE_GRACE_MS, IDLE_POLL_MS, () => {
      ended = !deps.pidAlive(pid);
      return ended || deps.statusOf(claim.sessionId) === "idle";
    });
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
  claim = step(claim, { state: "ended", ...(claim.note ? { note: claim.note } : {}) }, deps);

  // Nothing may run this conversation when the new one starts: two copies would write the same transcript.
  const other = deps.findSession(claim.sessionId);
  if (other) return fail(claim, `process ${other.pid} runs this conversation; nothing was launched`, deps);

  // 3. The launch: in the same terminal when it survived, else in a new one in the same folder.
  let open: boolean;
  try {
    open = await deps.driver.alive(ref);
  } catch (err) {
    // A new terminal next to one that still runs a shell could start a second copy later.
    return fail(
      claim,
      `could not tell whether the terminal is still open (${messageOf(err)}); nothing was launched`,
      deps,
    );
  }
  const command = launchCommand(
    config.launcher,
    claim.target,
    claim.sessionId,
    s.firstCwd,
    renderPrompt(config.resumePrompt, promptVars(claim, deps)),
  );
  const launched: Partial<Claim> = { state: "launched" };
  try {
    if (open) await deps.driver.send(ref, command, { waitSubmit: false });
    else launched.newTerminal = await deps.driver.create(s.firstCwd, s.name || s.sessionId, command, claim.sessionId);
  } catch (err) {
    // May have happened: not tried again; the check below tells.
    launched.note = withNote(claim, `the launch may not have happened: ${messageOf(err)}`);
  }
  claim = step(claim, launched, deps);

  // 4. The check: the conversation runs under the target. No retry: a failure is left for a person.
  const runs = await waitFor(
    deps,
    deps.now() + VERIFY_MS,
    VERIFY_POLL_MS,
    () => deps.findSession(claim.sessionId)?.profile === claim.target,
  );
  if (!runs)
    return fail(
      claim,
      `no session ${claim.sessionId} under ${claim.target} within ${VERIFY_MS / 1000} s; left for a person`,
      deps,
    );
  return step(claim, { state: "done" }, deps);
}

/** One rotation end to end (`turno rotate now`): `instruct`, then `finish` when the pause prompt went out. */
export async function rotateOne(d: RotateDecision, s: RotatableSession, deps: RotateDeps): Promise<Claim> {
  const claim = await instruct(d, s, deps);
  return taken.has(claim) && claim.state === "instructed" ? finish(claim, s, deps) : claim;
}
