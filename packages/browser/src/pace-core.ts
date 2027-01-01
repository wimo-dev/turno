import { siteKey } from "./health.js";
import type { PaceSettings } from "./pace.js";
import { type HostPattern, hostAllowed, parseHostPattern } from "./policy.js";
import { parseDuration } from "./units.js";

/**
 * The pace of an identity (`pace.ts`) at work: when the next request to a URL may go. Each budget
 * keeps the times it counted (a sliding window, kept in `pace.json` across restarts; a time past the
 * longest hold comes from a clock that went back and counts at the longest hold). A request waits for the latest slot
 * among the budgets its URL matches, and an agent's request also for the default's gap since its last
 * request to the site, give or take the jitter, which also spreads a held request's release.
 */

/** Longest hold: a call answers well within the two minutes after which MCP clients give up. */
export const MAX_HOLD_MS = 60_000;

type Budget = NonNullable<PaceSettings["budgets"]>[number];
type Rule = Budget & { windowMs: number; host: HostPattern; path: RegExp | undefined };

/** When a request may go (`at`, epoch ms), and the budget or default gap that decided it (`why`). */
type Slot = { at: number; why: string };

/** A path as Chrome sends it, compared: escapes in capitals (it sends `%c3%a9` as written) and `|` as `%7C`. */
const escapesUpper = (path: string) => path.replace(/%[0-9a-f]{2}/gi, (e) => e.toUpperCase()).replaceAll("|", "%7C");

function rule(b: Budget): Rule {
  const slash = b.match.indexOf("/");
  const host = parseHostPattern(slash < 0 ? b.match : b.match.slice(0, slash)) as HostPattern;
  // The path as the URL parser writes a request's (`/café` as `/caf%C3%A9`, `\` as `/`, `//` kept).
  const written = slash < 0 ? undefined : escapesUpper(new URL(`http://h${b.match.slice(slash)}`).pathname);
  const glob = written?.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const path = glob === undefined ? undefined : new RegExp(`^${glob.replace(/\*/g, ".*")}$`);
  return { ...b, windowMs: parseDuration(b.window)!, host, path };
}

export type Reservation = Slot & {
  released?: number;
  taken: boolean;
  deadline: number;
  rewriteWaitMs?: number;
  hits: Rule[];
  site?: string;
  gap?: number;
};

export function compile(settings: PaceSettings) {
  return {
    rules: (settings.budgets ?? []).map(rule),
    interval: settings.default?.interval,
    gapMs: settings.default ? parseDuration(settings.default.interval)! : 0,
    jitter: (settings.default?.jitter ?? 0) / 100,
  };
}
type Plan = ReturnType<typeof compile>;
export type PaceState = { log: Map<string, number[]>; lastAgent: Map<string, number>; pending: Set<Reservation> };

export function trimAgent(state: PaceState, now: number, { gapMs, jitter }: Plan) {
  const lastAgent = new Map<string, number>();
  for (const [k, t] of state.lastAgent)
    if (t >= now - (1 + jitter) * gapMs) lastAgent.set(k, Math.min(t, now + MAX_HOLD_MS));
  return lastAgent;
}

type Result = { state: PaceState } & (
  | { decision: "skip"; ticket?: undefined }
  | { decision: "stop"; ticket: Reservation; clamped: boolean }
  | { decision: "wait" | "admit"; ticket: Reservation }
);

type DecisionInput = {
  now: number;
  url: string;
  agent: boolean;
  plan: Plan;
  random: () => number;
  deadline: number;
  maxWaitMs?: number;
  except?: readonly string[];
};

// Admission gives the caller a ticket. Only release records the time it actually went out.
export function decide(
  state: PaceState,
  { now, url, agent, plan, random, deadline, maxWaitMs = MAX_HOLD_MS, except }: DecisionInput,
): Result {
  const { rules, interval, gapMs, jitter } = plan;
  const rulesFor = (u: URL) =>
    rules.filter((r) => hostAllowed([r.host], u) && (!r.path || r.path.test(escapesUpper(u.pathname))));
  const u = URL.parse(url);
  if (u?.protocol !== "http:" && u?.protocol !== "https:") return { decision: "skip", state };
  const paid = new Set((except ?? []).flatMap((e) => rulesFor(URL.parse(e) ?? u)));
  const hits = rulesFor(u).filter((r) => !paid.has(r));
  const site = siteKey(u.hostname);
  state = { ...state, lastAgent: trimAgent(state, now, plan) };
  const gap = agent && except === undefined && interval ? gapMs * (1 + jitter * (2 * random() - 1)) : undefined;
  if (!hits.length && gap === undefined) return { decision: "skip", state };
  state = { ...state, log: new Map(state.log), pending: new Set(state.pending) };
  let clamped = false;
  const pending = [...state.pending];
  const planned = (p: Reservation) => Math.min(p.at, now + MAX_HOLD_MS);
  const slots: Slot[] = hits.map((r) => {
    const kept = state.log.get(r.match)!.filter((t) => t > now - r.windowMs);
    const times = kept.map((t) => Math.min(t, now + MAX_HOLD_MS));
    clamped ||= times.some((t, i) => t !== kept[i]);
    state.log.set(r.match, times.slice());
    for (const p of pending) if (p.hits.includes(r)) times.push(planned(p));
    const full = times.length >= r.limit ? times[times.length - r.limit]! + r.windowMs : 0;
    // Not before the last slot: a budget's requests go in the order they took their slots (a page's
    // own request after a held one of the agent's too), which keeps at most `limit` in any window.
    return { at: Math.max(now, times.at(-1) ?? 0, full), why: `budget ${r.match} allows ${r.limit} per ${r.window}` };
  });
  if (gap !== undefined) {
    const why = `at least ${interval} between the agent's requests to ${site}`;
    const prior = pending.filter((p) => p.site === site).at(-1);
    const last = prior ? planned(prior) : state.lastAgent.get(site);
    slots.push({ at: Math.max(now, (last ?? Number.NEGATIVE_INFINITY) + gap), why });
  }
  const slot = slots.reduce((a, b) => (b.at > a.at ? b : a));
  if (slot.at > now) slot.at += jitter * gapMs * random();
  const ticket = { ...slot, taken: true, deadline, hits, gap, site: gap === undefined ? undefined : site };

  if (slot.at - now > Math.min(maxWaitMs, MAX_HOLD_MS))
    return { decision: "stop", state, ticket: { ...ticket, taken: false }, clamped };
  state.pending.add(ticket);
  return { decision: slot.at > now ? "wait" : "admit", state, ticket };
}

/** Only earlier tickets sharing a budget or gap can hold this one back. */
export function required(state: PaceState, now: () => number, slot: Reservation): number {
  let at = slot.at;
  for (const prior of state.pending) {
    if (prior === slot) break;
    if ((slot.site && prior.site === slot.site) || prior.hits.some((r) => slot.hits.includes(r)))
      return Math.max(at, prior.at, now() + 1);
  }
  for (const r of slot.hits) {
    const oldest = state.log.get(r.match)!.at(-r.limit);
    if (oldest !== undefined) at = Math.max(at, oldest + r.windowMs);
  }
  const last = slot.site === undefined ? undefined : state.lastAgent.get(slot.site);
  return last === undefined ? at : Math.max(at, last + slot.gap!);
}

// Returns the new state, and also marks each ticket it is given with the time it went out, which a
// later release of the same ticket reads: the one input this module writes to.
export function release(state: PaceState, at: number, slots: Reservation[]): PaceState {
  const pending = new Set(state.pending);
  const log = new Map(state.log);
  const lastAgent = new Map(state.lastAgent);
  for (const slot of slots) {
    const held = pending.delete(slot);
    // A rewrite uses one release time to find the request in every matching budget.
    let counted = Math.max(at, slot.released ?? at);
    for (const r of slot.hits) counted = Math.max(counted, log.get(r.match)!.at(-1) ?? at);
    for (const r of slot.hits) {
      const times = log.get(r.match)!.slice();
      log.set(r.match, times);
      const old = held || slot.released === undefined ? -1 : times.indexOf(slot.released);
      if (old >= 0) times.splice(old, 1);
      times.push(counted);
    }
    slot.released = counted;
    if (slot.site) lastAgent.set(slot.site, Math.max(counted, lastAgent.get(slot.site) ?? at));
  }
  return { pending, log, lastAgent };
}
