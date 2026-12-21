import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replaceFileSync } from "turno-core/paths";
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
const MAX_HOLD_MS = 60_000;

type Budget = NonNullable<PaceSettings["budgets"]>[number];
type Rule = Budget & { windowMs: number; host: HostPattern; path: RegExp | undefined };

/** A grace past a hold's slot: the request goes on, then its holder releases the hold. */
const HOLD_GRACE_MS = 1_000;

/** Who holds a request, and until when at most (its slot, epoch ms): an agent's call in `session`, or a page. */
export type Holder = { session?: string; agent: boolean; until: number };
type Hold = Holder & { from: number; to?: number };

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
  hits: Rule[];
  site?: string;
  gap?: number;
};

export const UNCOUNTED = "a rewritten request reached its new URL before its first one was counted";

export class PaceGate {
  private readonly pending = new Set<Reservation>();
  private readonly rules: Rule[];
  private readonly gapMs: number;
  private readonly jitter: number;
  /** Request times each budget counted (epoch ms, ascending, released only). */
  private readonly log = new Map<string, number[]>();
  /** The time of the agent's last request to each site. */
  private readonly lastAgent = new Map<string, number>();
  /** True when a budget or the default's gap paces anything. */
  get paces(): boolean {
    return this.rules.length > 0 || this.settings.default !== undefined;
  }

  /** Why a request to `url` may not go at all (it then takes no slot), checked before `reserve`. */
  refuse?: (url: string) => string | undefined;
  /**
   * When the last cool-down that `refuse` applies ends (epoch ms), or undefined with none on: the
   * route stays registered until then (`PaceRoute.sync`). It reads through the clears as `refuse`
   * does, so one cleared in another process has ended; whoever sets it calls `sync()` when a
   * cool-down starts, when it is cleared here, and when a check finds a clear from another process.
   */
  cooling?: () => number | undefined;
  private holds: Hold[] = [];

  constructor(
    private readonly settings: PaceSettings,
    private readonly file: string,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {
    this.rules = (settings.budgets ?? []).map(rule);
    this.gapMs = settings.default ? parseDuration(settings.default.interval)! : 0;
    this.jitter = (settings.default?.jitter ?? 0) / 100;
    this.reload();
  }

  /**
   * Reads the times other servers saved and keeps each time as often as the file or this server
   * counted it, whichever is more. Called when turno launches the identity's browser: the runtime
   * lock then keeps any other server from sending until this one closes it.
   */
  reload(): void {
    let kept: Record<string, number[]> = {};
    if (this.paces)
      try {
        const data = JSON.parse(readFileSync(this.file, "utf8"));
        const b = data?.budgets;
        const agent = data?.agent;
        const sorted = (v: unknown) => Array.isArray(v) && v.every((t, i) => Number.isFinite(t) && !(t < v[i - 1]));
        if (typeof b !== "object" || !b || Array.isArray(b) || !Object.values(b).every(sorted))
          throw new Error("it is not { budgets: { <match>: [<times, ascending>] } }");
        if (agent !== undefined) {
          if (
            !agent ||
            typeof agent !== "object" ||
            Array.isArray(agent) ||
            !Object.values(agent).every(Number.isFinite)
          )
            throw new Error("invalid agent request times");
          for (const [site, t] of Object.entries(agent as Record<string, number>))
            this.lastAgent.set(site, Math.max(t, this.lastAgent.get(site) ?? t));
        }
        kept = b as Record<string, number[]>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error(
            `${this.file} cannot be read (${(error as Error).message}); remove it to start the pace over`,
          );
      }
    const now = this.now();
    for (const r of this.rules) {
      const times = this.log.get(r.match) ?? [];
      // Match each file entry to at most one local release at the same millisecond.
      const counts = new Map<number, number>();
      // A held rewrite's hand-off is out of the log but in the file (`save`): it is this server's too.
      const held = [...this.pending].filter((p) => p.released !== undefined && p.hits.includes(r));
      for (const t of [...times, ...held.map((p) => p.released!)]) counts.set(t, (counts.get(t) ?? 0) + 1);
      for (const t of kept[r.match] ?? []) {
        const left = counts.get(t) ?? 0;
        if (left) counts.set(t, left - 1);
        else times.push(t);
      }
      this.log.set(
        r.match,
        times.filter((t) => t > now - r.windowMs).sort((a, b) => a - b),
      );
    }
  }

  /**
   * The slot of a request to `url`, taken when it is at most `maxWaitMs` away, never past the longest
   * hold (it is then counted at it), or only told when further (nothing is counted). Undefined when
   * nothing paces the URL. `agent`: the agent drives it, so the default's gap applies too.
   */
  reserve(
    url: string,
    agent: boolean,
    maxWaitMs = MAX_HOLD_MS,
    /** The URLs already charged for this request: only the budgets none of them matched, and no default gap. */
    except?: readonly string[],
  ): Reservation | undefined {
    const u = URL.parse(url);
    if (u?.protocol !== "http:" && u?.protocol !== "https:") return undefined;
    const now = this.now();
    const deadline = performance.now() + Math.min(maxWaitMs, MAX_HOLD_MS);
    const paid = new Set((except ?? []).flatMap((e) => this.rulesFor(URL.parse(e) ?? u)));
    const hits = this.rulesFor(u).filter((r) => !paid.has(r));
    const site = siteKey(u.hostname);
    this.trimAgent(now);
    const gap =
      agent && except === undefined && this.settings.default
        ? this.gapMs * (1 + this.jitter * (2 * this.random() - 1))
        : undefined;
    if (!hits.length && gap === undefined) return undefined;
    let clamped = false;
    const pending = [...this.pending];
    const planned = (p: Reservation) => Math.min(p.at, now + MAX_HOLD_MS);
    const slots: Slot[] = hits.map((r) => {
      const kept = this.log.get(r.match)!.filter((t) => t > now - r.windowMs);
      const times = kept.map((t) => Math.min(t, now + MAX_HOLD_MS));
      clamped ||= times.some((t, i) => t !== kept[i]);
      this.log.set(r.match, times.slice());
      for (const p of pending) if (p.hits.includes(r)) times.push(planned(p));
      const full = times.length >= r.limit ? times[times.length - r.limit]! + r.windowMs : 0;
      // Not before the last slot: a budget's requests go in the order they took their slots (a page's
      // own request after a held one of the agent's too), which keeps at most `limit` in any window.
      return { at: Math.max(now, times.at(-1) ?? 0, full), why: `budget ${r.match} allows ${r.limit} per ${r.window}` };
    });
    if (gap !== undefined) {
      const why = `at least ${this.settings.default!.interval} between the agent's requests to ${site}`;
      const prior = pending.filter((p) => p.site === site).at(-1);
      const last = prior ? planned(prior) : this.lastAgent.get(site);
      slots.push({ at: Math.max(now, (last ?? Number.NEGATIVE_INFINITY) + gap), why });
    }
    const slot = slots.reduce((a, b) => (b.at > a.at ? b : a));
    if (slot.at > now) slot.at += this.jitter * this.gapMs * this.random();
    const ticket = { ...slot, taken: true, deadline, hits, gap, site: gap === undefined ? undefined : site };
    if (slot.at - now > Math.min(maxWaitMs, MAX_HOLD_MS)) {
      // Saved, so a restart does not read the times ahead again.
      if (clamped) this.save();
      return { ...ticket, taken: false };
    }
    this.pending.add(ticket);
    return ticket;
  }

  /** The budgets that pace `u`, its path compared as Chrome sends it. */
  private rulesFor(u: URL) {
    return this.rules.filter((r) => hostAllowed([r.host], u) && (!r.path || r.path.test(escapesUpper(u.pathname))));
  }

  /** Only earlier tickets sharing a budget or gap can hold this one back. */
  required(slot: Reservation): number {
    let at = slot.at;
    for (const prior of this.pending) {
      if (prior === slot) break;
      if ((slot.site && prior.site === slot.site) || prior.hits.some((r) => slot.hits.includes(r)))
        return Math.max(at, prior.at, this.now() + 1);
    }
    for (const r of slot.hits) {
      const oldest = this.log.get(r.match)!.at(-r.limit);
      if (oldest !== undefined) at = Math.max(at, oldest + r.windowMs);
    }
    const last = slot.site === undefined ? undefined : this.lastAgent.get(slot.site);
    return last === undefined ? at : Math.max(at, last + slot.gap!);
  }

  probe(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    // save() writes a temporary file and renames it, so only the folder must be writable.
    accessSync(dirname(this.file), constants.W_OK | constants.X_OK);
    const file = statSync(this.file, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error(`${this.file} is not a file`);
  }

  /**
   * Puts a sent request that a rule rewrote back among the pending ones until its new URL's slot
   * (`until`), its hand-off time out of the log, so later requests on its budgets queue behind it.
   * `save` still writes that time, and `release` or `restore` ends the hold.
   */
  requeue(slot: Reservation, until: number): void {
    if (slot.released === undefined) throw new Error(UNCOUNTED);
    slot.at = Math.max(slot.released, until);
    for (const r of slot.hits) {
      const times = this.log.get(r.match)!;
      const index = times.indexOf(slot.released);
      if (index >= 0) times.splice(index, 1);
    }
    this.pending.add(slot);
  }

  /** Ends a hold that `release` did not: the request stopped, so its hand-off time counts again. */
  restore(slot: Reservation): void {
    if (slot.released === undefined || !this.pending.delete(slot)) return;
    for (const r of slot.hits) {
      const times = this.log.get(r.match)!;
      times.push(slot.released);
      times.sort((a, b) => a - b);
    }
    this.save();
  }

  release(...slots: Reservation[]): void {
    const at = this.now();
    for (const slot of slots) {
      const held = this.pending.delete(slot);
      for (const r of slot.hits) {
        const times = this.log.get(r.match)!;
        const old = held || slot.released === undefined ? -1 : times.indexOf(slot.released);
        if (old >= 0) times.splice(old, 1);
        times.push(at);
      }
      slot.released = at;
      if (slot.site) this.lastAgent.set(slot.site, at);
    }
    if (slots.some((s) => s.hits.length || s.site)) this.save();
  }

  unreserve(_url: string, slot: Reservation): void {
    this.pending.delete(slot);
  }

  /**
   * Marks a hold from now until the returned function runs (once), and never past its slot (`until`)
   * and a short grace: a hold nothing releases ends there all the same. Use `held` where it can.
   */
  hold(holder: Holder): () => void {
    const now = this.now();
    const hold: Hold = { ...holder, from: now };
    // Kept an hour after they end: longer than the watchdog looks back.
    this.holds = [...this.holds.filter((h) => this.end(h, now) > now - 3_600_000), hold];
    return () => {
      hold.to ??= this.now();
    };
  }

  /** `work`, as a hold of `holder` while it runs. */
  async held<T>(holder: Holder, work: () => Promise<T>): Promise<T> {
    return await Promise.resolve().then(work).finally(this.hold(holder));
  }

  /** True while a hold of the agent's runs, in `session` or in any: the background server is busy. */
  holding(session?: string): boolean {
    const now = this.now();
    const mine = (h: Holder) => h.agent && (session === undefined || h.session === session);
    return this.holds.some((h) => mine(h) && h.to === undefined && h.until + HOLD_GRACE_MS > now);
  }

  /** How long the agent's holds in `session` ran since `since` (epoch ms): overlapping ones count once. */
  heldMs(session: string | undefined, since: number): number {
    const now = this.now();
    const spans = this.holds
      .filter((h) => h.agent && h.session === session)
      .map((h) => [Math.max(h.from, since), this.end(h, now)] as const)
      .sort((a, b) => a[0] - b[0]);
    let [total, reached] = [0, since];
    for (const [from, to] of spans)
      [total, reached] = [total + Math.max(0, to - Math.max(from, reached)), Math.max(reached, to)];
    return total;
  }

  private end(h: Hold, now: number): number {
    return Math.min(h.to ?? now, h.until + HOLD_GRACE_MS, now);
  }

  private trimAgent(now: number): void {
    // A time past the longest hold comes from a clock that went back: it is brought back to it (a held
    // request still goes out after it). One older than the longest gap can no longer hold anything.
    for (const [k, t] of this.lastAgent)
      if (t < now - (1 + this.jitter) * this.gapMs) this.lastAgent.delete(k);
      else this.lastAgent.set(k, Math.min(t, now + MAX_HOLD_MS));
  }

  private dirty = false;

  /** Saves again if the last save failed: called when the browser closes. */
  retrySave(): void {
    if (this.dirty) this.save();
  }

  private save(): void {
    this.dirty = true;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    this.trimAgent(this.now());
    const budgets = Object.fromEntries(this.log);
    // Keep the hand-off on disk until the rewrite goes, even during an unrelated save.
    for (const slot of this.pending)
      if (slot.released !== undefined)
        for (const r of slot.hits) budgets[r.match] = [...budgets[r.match]!, slot.released].sort((a, b) => a - b);
    const data = { budgets, agent: Object.fromEntries(this.lastAgent) };
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    replaceFileSync(tmp, this.file);
    this.dirty = false;
  }
}
