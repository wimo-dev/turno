import { createHash } from "node:crypto";
import { siteKey } from "./health.js";
import { isValidIdentityId } from "./ids.js";
import { compile, decide, MAX_HOLD_MS, release, type Reservation } from "./pace-core.js";
import { paceMatch, type PaceSettings, paceProblems } from "./pace.js";

type Write = { version: string } | { conflict: true };
export type StoreEntry = { value: string; version: string };
export interface StateStore {
  get(key: string): Promise<StoreEntry | undefined>;
  put(key: string, value: string, opts: { ifVersion: string | null }): Promise<Write>;
  list(prefix: string): AsyncIterable<string>;
}

export type { PaceSettings };
export type PaceErrorCode = "STORE" | "CONFLICT" | "LIMIT" | "TIMEOUT" | "CLOSED" | "COOLING";
export type PaceEvent = {
  type: "admit" | "hold" | "stop" | "error" | "refused" | "cool" | "end";
  at: number;
  host?: string;
  rule?: string;
  code?: PaceErrorCode;
};
export class PaceError extends Error {
  constructor(
    readonly code: PaceErrorCode,
    message: string = code,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PaceError";
  }
  /** With `COOLING`: the cooling site and the end of its cool-down (ISO). */
  declare site?: string;
  declare until?: string;
}
export type CoolDown = { site: string; since: string; until: string; reason: string };

function check(ok: unknown): asserts ok {
  if (!ok) throw new PaceError("STORE");
}
function validate(key: string) {
  const id = /^identity\/([^/]+)\/(?:pace|cooldown)$/.exec(key)?.[1];
  check(id && isValidIdentityId(id) && Buffer.byteLength(key) <= 256);
}
const fits = (value: string) => typeof value === "string" && Buffer.byteLength(value) <= 8 * 1024 * 1024;
function decode(value: string) {
  check(fits(value));
  const data = JSON.parse(value) as {
    v: number;
    w: number;
    log: Record<string, number[]>;
    agent: Record<string, number>;
  };
  const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v);
  check(record(data) && Number.isSafeInteger(data.v));
  if (data.v !== 1)
    throw new PaceError(
      "STORE",
      data.v > 1 ? `stored by a newer version: v${data.v}` : `unsupported stored version: v${data.v}`,
    );
  check(Object.keys(data).length === 4 && writeLimit(data.w) && record(data.log) && record(data.agent));
  const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
  for (const [id, a] of Object.entries(data.log))
    check(/^[a-f0-9]{64}$/.test(id) && Array.isArray(a) && a.every((n, i) => time(n) && (!i || n >= a[i - 1]!)));
  for (const [host, t] of Object.entries(data.agent))
    check(host && new URL(`http://${host}`).hostname === host && time(t));
  return { w: data.w, log: new Map(Object.entries(data.log)), lastAgent: new Map(Object.entries(data.agent)) };
}
type Cool = { since: number; until: number; reason: string };
function decodeCool(value: string): Map<string, Cool> {
  check(fits(value));
  const data = JSON.parse(value) as { v: number; sites: Record<string, Cool> };
  check(data && typeof data === "object" && Number.isSafeInteger(data.v));
  if (data.v !== 1) throw new PaceError("STORE", `cool-downs stored by another version: v${data.v}`);
  check(Object.keys(data).length === 2 && data.sites && typeof data.sites === "object");
  const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
  // A host, not necessarily this build's site key: a release with another suffix list never matches it.
  for (const [site, c] of Object.entries(data.sites))
    check(
      site &&
        new URL(`http://${site}`).hostname === site &&
        time(c?.since) &&
        time(c.until) &&
        c.since <= c.until &&
        reason(c.reason),
    );
  return new Map(Object.entries(data.sites));
}
const reason = (r: unknown) => typeof r === "string" && r.length <= 200;
const writeLimit = (n: unknown) => Number.isInteger(n) && (n as number) >= 50 && (n as number) <= 10000;

export function memoryStore(): StateStore {
  const map = new Map<string, StoreEntry>();
  let serial = 0;
  return {
    async get(key) {
      validate(key);
      return structuredClone(map.get(key));
    },
    async put(key, value, { ifVersion }) {
      validate(key);
      try {
        key.endsWith("/cooldown") ? decodeCool(value) : decode(value);
      } catch (cause) {
        throw failure(cause);
      }
      if ((map.get(key)?.version ?? null) !== ifVersion) return { conflict: true };
      const version = String(++serial);
      map.set(key, { value, version });
      return { version };
    },
    async *list(prefix) {
      for (const key of map.keys()) if (key.startsWith(prefix)) yield key;
    },
  };
}

function failure(cause: unknown) {
  return cause instanceof PaceError ? cause : new PaceError("STORE", "STORE", { cause });
}
export type PaceOptions = {
  store: StateStore;
  identity: string;
  settings: Omit<PaceSettings, "default">;
  maxWriteMs?: number;
};
export type Pace = ReturnType<typeof createPace>;
function siteOfUrl(url: string, what: string): string {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
    throw new TypeError(
      `${what} takes an http or https URL, got ${parsed ? parsed.protocol : "one that does not parse"}`,
    );
  const site = siteKey(parsed.hostname);
  // A site the stored form could not read back (".", "0.." and the like) is refused here.
  if (URL.parse(`http://${site}`)?.hostname !== site)
    throw new TypeError(`${what} takes a URL whose host names a site, got ${JSON.stringify(parsed.hostname)}`);
  return site;
}
export function createPace({ store, identity, settings, maxWriteMs = 500 }: PaceOptions) {
  if (typeof identity !== "string" || !isValidIdentityId(identity)) throw new TypeError("identity must be a valid id");
  if (typeof store?.get !== "function" || typeof store.put !== "function")
    throw new TypeError("store must be a StateStore");
  const key = `identity/${identity}/pace`;
  const coolKey = `identity/${identity}/cooldown`;
  const problems: string[] = [];
  paceProblems(settings, "chrome", problems);
  if (!settings || problems.length) throw new TypeError(problems.join("\n") || "settings is required");
  if ((settings as PaceSettings).default)
    throw new TypeError("settings.default (the agent's interval) is not used by this entry");
  if (!writeLimit(maxWriteMs)) throw new TypeError("maxWriteMs must be an integer from 50 to 10000");
  const base = compile(settings);
  // The window is part of the id: workers that count one match over different windows never trim each other's.
  for (const rule of base.rules)
    rule.match = createHash("sha256")
      .update(`${paceMatch(rule.match)} ${rule.windowMs}`)
      .digest("hex");
  // Windows grow by 200 ms of clock skew plus the slowest write any worker
  // allows (`w`, stored, never lowered), since a request goes out up to that long after its time.
  const plans = new Map<number, { plan: typeof base; windows: Map<string, number> }>();
  function planFor(w: number) {
    let found = plans.get(w);
    if (!found) {
      const extra = 200 + w;
      const plan = { ...base, rules: base.rules.map((r) => ({ ...r, windowMs: r.windowMs + extra })) };
      found = { plan, windows: new Map(plan.rules.map((r) => [r.match, r.windowMs])) };
      plans.set(w, found);
    }
    return found;
  }
  const { plan } = planFor(maxWriteMs);
  // A fresh state for each use: nothing one attempt does can reach the next.
  const empty = () => ({
    log: new Map(base.rules.map((r) => [r.match, [] as number[]])),
    lastAgent: new Map<string, number>(),
    pending: new Set<Reservation>(),
  });
  const queue = new Map<Reservation, Promise<void>>();
  const events: PaceEvent[] = [];
  let tail = Promise.resolve();
  const note = (type: PaceEvent["type"], host: string, code?: PaceErrorCode) => {
    events.push({ type, at: Date.now(), host, code });
    if (events.length > 100) events.shift();
  };
  const shown = (site: string, c: Cool): CoolDown => ({
    site,
    since: new Date(c.since).toISOString(),
    until: new Date(c.until).toISOString(),
    reason: c.reason,
  });
  function sitesOf(entry: StoreEntry | undefined) {
    check(entry === undefined || typeof entry.version === "string");
    return entry ? decodeCool(entry.value) : new Map<string, Cool>();
  }
  function activeCool(entry: StoreEntry | undefined, site: string) {
    const c = sitesOf(entry).get(site);
    return c && c.until > Date.now() ? shown(site, c) : undefined;
  }
  function refuseCooling(entry: StoreEntry | undefined, site: string) {
    const cool = activeCool(entry, site);
    if (!cool) return;
    const e = new PaceError("COOLING", `${site} is cooling down until ${cool.until}: ${cool.reason}`);
    throw Object.assign(e, { site, until: cool.until });
  }
  // The same ifVersion loop as admit: eight lost races are CONFLICT, a late or uncertain write STORE.
  async function writeCool(change: (sites: Map<string, Cool>, now: number) => boolean) {
    try {
      for (let conflicts = 0; conflicts < 8; conflicts++) {
        const entry = await store.get(coolKey);
        const start = performance.now();
        const sites = sitesOf(entry);
        const now = Date.now();
        for (const [site, c] of sites) if (c.until <= now) sites.delete(site);
        if (!change(sites, now)) return false;
        const value = JSON.stringify({ v: 1, sites: Object.fromEntries(sites) });
        check(fits(value));
        const reply = await store.put(coolKey, value, { ifVersion: entry?.version ?? null });
        if ("version" in reply) {
          check(typeof reply.version === "string" && !("conflict" in reply));
          if (performance.now() - start > maxWriteMs) throw new PaceError("STORE", "the store answered too late");
          return true;
        }
        check("conflict" in reply && reply.conflict === true);
      }
      throw new PaceError("CONFLICT");
    } catch (error) {
      throw failure(error);
    }
  }
  /** Cools the site of `url` for `forMs`; a later, longer one extends it with a new `since`. */
  function coolDown(url: string, { forMs, reason: why }: { forMs: number; reason: string }): Promise<CoolDown> {
    const site = siteOfUrl(url, "coolDown");
    if (!Number.isInteger(forMs) || forMs < 1000 || forMs > 86_400_000)
      throw new TypeError("forMs must be a whole number of milliseconds from 1 s to 24 h");
    if (!reason(why)) throw new TypeError("reason must be a string of up to 200 characters");
    return (async () => {
      let kept: Cool | undefined;
      await writeCool((sites, now) => {
        const old = sites.get(site);
        kept = old && old.until >= now + forMs ? old : { since: now, until: now + forMs, reason: why };
        sites.set(site, kept);
        return kept !== old;
      });
      note("cool", site);
      return shown(site, kept!);
    })();
  }
  /** The cool-down of the site of `url` when it is cooling now. */
  function cooling(url: string): Promise<CoolDown | undefined> {
    const site = siteOfUrl(url, "cooling");
    return (async () => activeCool(await store.get(coolKey), site))().catch((error) => {
      throw failure(error);
    });
  }
  /** Ends the cool-down of `site` that started at `since`, and only that one. */
  function endCoolDown(site: string, since: string): Promise<boolean> {
    const at = Date.parse(since);
    if (typeof site !== "string" || !site || Number.isNaN(at))
      throw new TypeError("endCoolDown takes a site and the since of its cool-down, as cooling() gives them");
    const target = siteKey(site);
    if (URL.parse(`http://${target}`)?.hostname !== target)
      throw new TypeError(`endCoolDown takes a site, got ${JSON.stringify(site)}`);
    return writeCool((sites) => sites.get(target)?.since === at && sites.delete(target)).then((ended) => {
      if (ended) note("end", target);
      return ended;
    });
  }
  async function admit(url: string, { signal }: { signal?: AbortSignal } = {}) {
    // Only http and https requests are paced: any other URL would pass uncounted.
    const site = siteOfUrl(url, "admit");
    const host = new URL(url).hostname;
    const deadline = performance.now() + MAX_HOLD_MS;
    let ticket: Reservation | undefined,
      held = false,
      admitted = false;
    function record(type: PaceEvent["type"], at = Date.now(), code?: PaceErrorCode) {
      if (type === "hold" && held) return;
      if (type === "hold") held = true;
      events.push({ type, at, host, rule: ticket?.hits[0]?.match, code });
      if (events.length > 100) events.shift();
    }
    let sleep: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MAX_HOLD_MS);
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const cancel = new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
    function guard() {
      if (signal?.aborted) throw new PaceError("CLOSED", "CLOSED", { cause: signal.reason });
      if (stop.aborted || performance.now() >= deadline) throw new PaceError("TIMEOUT");
    }
    const input = { url, agent: false, plan, random: Math.random, deadline };
    async function attempt() {
      guard();
      // The cool-downs are read with the pace, so a site that starts cooling while a call waits refuses it too.
      const [entry, coolEntry] = await Promise.all([store.get(key), store.get(coolKey)]);
      guard();
      check(entry === undefined || typeof entry.version === "string");
      const { w: stored = 0, ...data } = entry ? decode(entry.value) : {};
      refuseCooling(coolEntry, site);
      const state = { ...empty(), ...data };
      const w = Math.max(maxWriteMs, stored),
        extra = 200 + w,
        { plan, windows } = planFor(w);
      const start = performance.now(),
        now = Date.now();
      for (const id of windows.keys()) if (!state.log.has(id)) state.log.set(id, []);
      const result = decide(state, { ...input, plan, now, maxWaitMs: deadline - start });
      if (result.decision === "stop" || !result.ticket) throw new PaceError("LIMIT");
      if (result.decision === "wait") return result.ticket.at - now;
      const sent = release(result.state, now, [result.ticket]);
      for (const [id, times] of sent.log) {
        const newest = times.at(-1);
        if (newest === undefined || newest < now - (windows.get(id) ?? 86400000 + extra)) sent.log.delete(id);
      }
      // Keep other workers' sites for the longest interval any worker may use (10 min, jitter 100 %).
      for (const [other, t] of state.lastAgent)
        if (!sent.lastAgent.has(other) && t >= now - 1_200_000 - extra) sent.lastAgent.set(other, t);
      const value = JSON.stringify({
        v: 1,
        w,
        log: Object.fromEntries(sent.log),
        agent: Object.fromEntries(sent.lastAgent),
      });
      check(fits(value));
      guard();
      const reply = await store.put(key, value, { ifVersion: entry?.version ?? null });
      guard();
      if ("version" in reply) {
        check(typeof reply.version === "string" && !("conflict" in reply));
        if (performance.now() - start > maxWriteMs) throw new PaceError("STORE", "the store answered too late");
        record("admit", now);
        admitted = true;
        return;
      }
      check("conflict" in reply && reply.conflict === true);
      return 0;
    }
    async function run() {
      guard();
      ticket = decide(empty(), { ...input, now: Date.now(), maxWaitMs: deadline - performance.now() }).ticket;
      // A URL no budget matches is not paced, but a cooling site refuses it all the same.
      if (!ticket) return refuseCooling(await store.get(coolKey), site);
      const prior = [...queue].filter(([p]) => p.hits.some((r) => ticket!.hits.includes(r)));
      if (prior.length) {
        // Never hold for a site that cools: refuse before waiting on this instance's earlier calls.
        refuseCooling(await store.get(coolKey), site);
        guard();
        record("hold");
        await Promise.allSettled(prior.map(([, p]) => p));
      }
      for (let conflicts = 0; conflicts < 8; ) {
        guard();
        // One identity per instance. Keep the lock through the write, never through a hold.
        const job = tail.then(attempt);
        // Released when this call settles, so a store call that never answers holds no one else.
        tail = Promise.race([job, cancel]).then(
          () => {},
          () => {},
        );
        const wait = await job;
        if (wait === undefined) return;
        if (!wait) {
          conflicts++;
          continue;
        }
        record("hold");
        await Promise.race([
          cancel,
          new Promise<void>((resolve) => {
            sleep = setTimeout(resolve, Math.ceil(wait));
          }),
        ]);
      }
      throw new PaceError("CONFLICT");
    }
    try {
      const job = Promise.race([run(), cancel]);
      if (ticket) queue.set(ticket, job);
      await job;
      // Once the write is acknowledged the slot is spent: a deadline that passes now does not undo it.
      if (!admitted) guard();
    } catch (error) {
      const e = failure(error);
      record(e.code === "LIMIT" ? "stop" : e.code === "COOLING" ? "refused" : "error", Date.now(), e.code);
      throw e;
    } finally {
      clearTimeout(timer);
      clearTimeout(sleep!);
      controller.abort();
      if (ticket) queue.delete(ticket);
    }
  }
  return { admit, coolDown, cooling, endCoolDown, events: () => structuredClone(events) };
}
