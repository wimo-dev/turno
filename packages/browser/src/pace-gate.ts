import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import type { PaceSettings } from "./pace.js";
import {
  compile,
  decide,
  MAX_HOLD_MS,
  type PaceState,
  type Reservation,
  release,
  required,
  trimAgent,
} from "./pace-core.js";
export type { Reservation } from "./pace-core.js";

/** A grace past a hold's slot: the request goes on, then its holder releases the hold. */
const HOLD_GRACE_MS = 1_000;

/** Who holds a request, and until when at most (its slot, epoch ms): an agent's call in `session`, or a page. */
export type Holder = { session?: string; agent: boolean; until: number };
type Hold = Holder & { from: number; to?: number };

export const UNCOUNTED = "a rewritten request reached its new URL before its first one was counted";

export class PaceGate {
  private pending = new Set<Reservation>();
  private readonly plan;
  private get rules() {
    return this.plan.rules;
  }
  private get state(): PaceState {
    return { log: this.log, lastAgent: this.lastAgent, pending: this.pending };
  }
  private apply(state: PaceState) {
    for (const [key, times] of state.log) this.log.set(key, times);
    this.pending = state.pending;
    this.lastAgent = state.lastAgent;
  }
  /** Request times each budget counted (epoch ms, ascending, released only). */
  private readonly log = new Map<string, number[]>();
  /** The time of the agent's last request to each site. */
  private lastAgent = new Map<string, number>();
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
    this.plan = compile(settings);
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
        const validTimes = (v: unknown) => Array.isArray(v) && v.every(Number.isFinite);
        if (typeof b !== "object" || !b || Array.isArray(b) || !Object.values(b).every(validTimes))
          throw new Error("it is not { budgets: { <match>: [<times>] } }");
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
      // Older logs can be out of order after the clock moved back. Sort the merged times once.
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
    priorDeadline?: number,
  ): Reservation | undefined {
    const u = URL.parse(url);
    if (u?.protocol !== "http:" && u?.protocol !== "https:") return undefined;
    const now = this.now();
    const start = performance.now();
    const originalWait = maxWaitMs;
    if (priorDeadline !== undefined) maxWaitMs = Math.min(maxWaitMs, Math.max(0, priorDeadline - start));
    const deadline = start + Math.min(maxWaitMs, MAX_HOLD_MS);
    const result = decide(this.state, {
      now,
      url,
      agent,
      plan: this.plan,
      random: this.random,
      deadline,
      maxWaitMs,
      except,
    });
    this.apply(result.state);
    if (result.decision === "stop" && result.clamped) this.save();
    if (result.ticket && maxWaitMs < originalWait) result.ticket.rewriteWaitMs = maxWaitMs;
    return result.ticket;
  }

  required(slot: Reservation): number {
    return required(this.state, () => this.now(), slot);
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
    this.apply(release(this.state, at, slots));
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

  private dirty = false;

  /** Saves again if the last save failed: called when the browser closes. */
  retrySave(): void {
    if (this.dirty) this.save();
  }

  private save(): void {
    this.dirty = true;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    this.lastAgent = trimAgent(this.state, this.now(), this.plan);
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
