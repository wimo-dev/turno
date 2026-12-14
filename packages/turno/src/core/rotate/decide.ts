import type { RotateConfig } from "../config.js";

/**
 * The decision of `turno rotate`: which live sessions move and to which profile. Pure: it reads what
 * it is given and does no I/O, so the watcher and the tests feed it the same way. Time is in epoch
 * seconds everywhere, in `now` and in every timestamp of the input.
 */

/** Percent points of a target's headroom that one assignment uses up, so several sessions spread out. */
export const ASSIGN_POINTS = 10;

/** A target needs its 5-hour window under this many percent used... */
const FIVE_HOUR_LIMIT = 70;
/** ...and its weekly window under this many. */
const WEEK_LIMIT = 90;
/** A snapshot older than this says nothing about the account now. */
const STALE_AFTER = 10 * 60;
/** Without a burn rate, a reset closer than this is assumed to come before the account runs out. */
const NO_BURN_MIN_RESET = 20 * 60;
/** One session is not rotated twice within this long... */
const MIN_GAP = 30 * 60;
/** ...nor more than this many times in a day. */
const MAX_PER_DAY = 3;
const DAY = 24 * 60 * 60;
/** The burn rate reads the last hour of samples, and needs two of them at least this far apart. */
const BURN_SPAN = 60 * 60;
const BURN_MIN_SPAN = 5 * 60;

/** What the status line last wrote about one profile, plus whether it can take a session on this host. */
export interface Usage {
  profile: string;
  fiveHour: { used: number; resetsAt: number | null } | null;
  week: { used: number; resetsAt: number | null } | null;
  /** When the snapshot was written; null when it does not say. */
  updatedAt: number | null;
  loggedIn: boolean;
  /** Until when the profile is marked exhausted; null when it is not. */
  exhaustedUntil: number | null;
}

/** One reading of a profile's windows, kept by the watcher for the burn rate. */
export interface Sample {
  profile: string;
  at: number;
  fiveHour: number | null;
  week: number | null;
}

/** Past rotations per session, in epoch seconds. */
export interface History {
  [sessionId: string]: number[];
}

export type Decision =
  | {
      kind: "rotate";
      sessionId: string;
      source: string;
      target: string;
      /** Percent used of the window that triggered. */
      percent: number;
      window: "fiveHour" | "week";
      /** Seconds until that window resets. */
      resetIn: number;
    }
  | { kind: "no-target"; sessionId: string; source: string; percent: number }
  | { kind: "skip"; sessionId: string; reason: string };

export interface DecideInput {
  now: number;
  config: RotateConfig;
  /** Live interactive sessions with the profile they run under. */
  sessions: { sessionId: string; profile: string }[];
  usage: Usage[];
  samples: Sample[];
  history: History;
  /** Sessions with a rotation in progress. */
  claimed: Set<string>;
  /** Sessions whose rotation failed and waits for `turno rotate clear`. */
  failed?: Set<string>;
  /**
   * Whether `target` can resume this conversation (it sees the transcript); a profile that cannot is never
   * its target. Every profile can when this is not given.
   */
  canResume?(sessionId: string, target: string): boolean;
  /** Percent points of headroom already handed out per target in the last hour. */
  handedOut: Record<string, number>;
  /** When rotate last moved a session into each profile; a profile missing here counts as never. */
  lastAssigned?: Record<string, number>;
}

type WindowName = "fiveHour" | "week";
const WINDOWS: WindowName[] = ["fiveHour", "week"];
const LABEL: Record<WindowName, string> = { fiveHour: "5-hour", week: "weekly" };

/**
 * Percent per second at which a profile's window has been rising over the last hour, or undefined
 * with fewer than two readings 5 minutes apart. A drop means the window reset, so only what follows
 * the last drop counts.
 */
export function burnRate(samples: Sample[], profile: string, window: WindowName, now: number): number | undefined {
  const points: { at: number; used: number }[] = [];
  for (const s of samples) {
    const used = s[window];
    if (s.profile !== profile || used === null || s.at > now || s.at < now - BURN_SPAN) continue;
    points.push({ at: s.at, used });
  }
  points.sort((a, b) => a.at - b.at);
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    const before = points[i - 1];
    const here = points[i];
    if (before && here && here.used < before.used) start = i;
  }
  const first = points[start];
  const last = points[points.length - 1];
  if (!first || !last || last.at - first.at < BURN_MIN_SPAN) return undefined;
  return (last.used - first.used) / (last.at - first.at);
}

/** Percent used now: a missing window, or one that already reset, is empty. */
export function usedNow(w: Usage[WindowName], now: number): number {
  if (w === null || (w.resetsAt !== null && w.resetsAt <= now)) return 0;
  return w.used;
}

/** "10m", "3h20m", "3d": short enough for a log line. */
function span(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)}d`;
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h${minutes % 60}m`;
}

interface Trigger {
  trigger: true;
  window: WindowName;
  percent: number;
  resetIn: number;
}
interface Wait {
  trigger: false;
  percent: number;
  reason: string;
}

/** Whether one window of the source asks for a move; undefined while it is under the threshold. */
function assess(u: Usage, window: WindowName, input: DecideInput): Trigger | Wait | undefined {
  const { now, config } = input;
  const w = u[window];
  const percent = usedNow(w, now);
  if (w === null || percent < config.threshold) return undefined;
  const label = LABEL[window];
  if (w.resetsAt === null) {
    return { trigger: false, percent, reason: `${label} window is at ${percent}% and has no reset time` };
  }
  const resetIn = w.resetsAt - now;
  const rate = burnRate(input.samples, u.profile, window, now);
  const late =
    rate === undefined
      ? resetIn > NO_BURN_MIN_RESET
      : resetIn > (rate > 0 ? Math.max(0, 100 - percent) / rate : Number.POSITIVE_INFINITY);
  if (late) return { trigger: true, window, percent, resetIn };
  const why = rate === undefined ? `under ${span(NO_BURN_MIN_RESET)} with no burn rate` : "before it runs out";
  return { trigger: false, percent, reason: `${label} window resets in ${span(resetIn)}, ${why}` };
}

/** Why a session may not rotate again yet, from its past rotations. */
function capReason(past: number[], now: number): string | undefined {
  const recent = past.filter((t) => now - t < MIN_GAP);
  if (recent.length > 0) return `rotated ${Math.round((now - Math.max(...recent)) / 60)} min ago`;
  const today = past.filter((t) => now - t < DAY);
  if (today.length >= MAX_PER_DAY) return `rotated ${today.length} times in the last 24h`;
  return undefined;
}

/** Why a profile is outside the pool, or undefined when it is in. */
function outsidePool(profile: string, config: RotateConfig, byProfile: Map<string, Usage>): string | undefined {
  if (config.exclude.includes(profile)) return "profile is excluded";
  // With no explicit pool, a profile is in it unless it is known to be logged out; one with no usage
  // entry at all is left to the "usage unknown" check.
  const inPool = config.pool.length > 0 ? config.pool.includes(profile) : byProfile.get(profile)?.loggedIn !== false;
  return inPool ? undefined : "profile is not in the pool";
}

export type TargetInput = Pick<DecideInput, "now" | "config" | "usage" | "handedOut" | "lastAssigned">;

/**
 * The target for a session of `source`: a logged-in pool profile, not exhausted, with the most headroom
 * left once what was handed out counts; ties to the one rotated into longest ago, then by name. `accept`,
 * asked last, may turn a profile down. Undefined when no profile has room.
 */
export function bestTarget(
  input: TargetInput,
  source: string,
  accept?: (profile: string) => boolean,
): string | undefined {
  const { now, config, handedOut } = input;
  const lastAssigned = input.lastAssigned ?? {};
  const byProfile = new Map(input.usage.map((u) => [u.profile, u]));
  let best: { profile: string; room: number; last: number } | undefined;
  for (const u of input.usage) {
    if (u.profile === source || !u.loggedIn || outsidePool(u.profile, config, byProfile)) continue;
    if (u.exhaustedUntil !== null && u.exhaustedUntil > now) continue;
    const room =
      Math.min(FIVE_HOUR_LIMIT - usedNow(u.fiveHour, now), WEEK_LIMIT - usedNow(u.week, now)) -
      (handedOut[u.profile] ?? 0);
    // Headroom above 0 is the same as 5-hour < 70% and weekly < 90% once what was handed out counts.
    if (room <= 0) continue;
    const last = lastAssigned[u.profile] ?? 0;
    const better =
      !best ||
      room > best.room ||
      (room === best.room && (last < best.last || (last === best.last && u.profile < best.profile)));
    if (better && (!accept || accept(u.profile))) best = { profile: u.profile, room, last };
  }
  return best?.profile;
}

export function decide(input: DecideInput): Decision[] {
  const { now, config } = input;
  const byProfile = new Map(input.usage.map((u) => [u.profile, u]));
  // Local copies: every assignment of this call counts for the next one, and the input stays as it was.
  const handedOut = { ...input.handedOut };
  const lastAssigned = { ...input.lastAssigned };

  return input.sessions.map((s): Decision => {
    const skip = (reason: string): Decision => ({ kind: "skip", sessionId: s.sessionId, reason });
    if (input.failed?.has(s.sessionId)) return skip("a failed rotation waits for turno rotate clear");
    if (input.claimed.has(s.sessionId)) return skip("a rotation is already in progress (claim)");
    const outside = outsidePool(s.profile, config, byProfile);
    if (outside) return skip(outside);
    const u = byProfile.get(s.profile);
    if (!u || u.updatedAt === null || now - u.updatedAt > STALE_AFTER) return skip("usage unknown");

    // The window closest to its limit speaks for the session; five-hour first on a tie.
    let top: Trigger | undefined;
    let wait: Wait | undefined;
    for (const window of WINDOWS) {
      const v = assess(u, window, input);
      if (!v) continue;
      if (v.trigger) {
        if (!top || v.percent > top.percent) top = v;
      } else if (!wait || v.percent > wait.percent) wait = v;
    }
    if (!top) return skip(wait ? wait.reason : `below the ${config.threshold}% threshold`);

    const capped = capReason(input.history[s.sessionId] ?? [], now);
    if (capped) return skip(capped);

    const targets = { now, config, usage: input.usage, handedOut, lastAssigned };
    const canResume = input.canResume;
    const target = bestTarget(targets, s.profile, canResume && ((p) => canResume(s.sessionId, p)));
    if (target === undefined) {
      if (canResume && bestTarget(targets, s.profile) !== undefined)
        return skip("no profile with room can see this conversation (its transcript)");
      return { kind: "no-target", sessionId: s.sessionId, source: s.profile, percent: top.percent };
    }
    handedOut[target] = (handedOut[target] ?? 0) + ASSIGN_POINTS;
    lastAssigned[target] = now;
    return {
      kind: "rotate",
      sessionId: s.sessionId,
      source: s.profile,
      target,
      percent: top.percent,
      window: top.window,
      resetIn: top.resetIn,
    };
  });
}
