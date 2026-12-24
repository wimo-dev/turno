import { createHash } from "node:crypto";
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
export type PaceErrorCode = "STORE" | "CONFLICT" | "LIMIT" | "TIMEOUT" | "CLOSED";
export type PaceEvent = {
  type: "admit" | "hold" | "stop" | "error";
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
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new PaceError("STORE");
}
function validate(key: string) {
  const id = /^identity\/([^/]+)\/pace$/.exec(key)?.[1];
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
        decode(value);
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
export function createPace({ store, identity, settings, maxWriteMs = 500 }: PaceOptions) {
  if (typeof identity !== "string" || !isValidIdentityId(identity)) throw new TypeError("identity must be a valid id");
  if (typeof store?.get !== "function" || typeof store.put !== "function")
    throw new TypeError("store must be a StateStore");
  const key = `identity/${identity}/pace`;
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
  const empty = {
    log: new Map(base.rules.map((r) => [r.match, [] as number[]])),
    lastAgent: new Map<string, number>(),
    pending: new Set<Reservation>(),
  };
  const queue = new Map<Reservation, Promise<void>>();
  const events: PaceEvent[] = [];
  let tail = Promise.resolve();
  async function admit(url: string, { signal }: { signal?: AbortSignal } = {}) {
    // Only http and https requests are paced: any other URL would pass uncounted.
    const parsed = URL.parse(url);
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
      throw new TypeError(
        `admit takes an http or https URL, got ${parsed ? parsed.protocol : "one that does not parse"}`,
      );
    const host = parsed.hostname;
    const deadline = performance.now() + MAX_HOLD_MS;
    let ticket: Reservation | undefined,
      held = false;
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
      const entry = await store.get(key);
      guard();
      check(entry === undefined || typeof entry.version === "string");
      const { w: stored = 0, ...data } = entry ? decode(entry.value) : {};
      const state = { ...empty, ...data };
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
      for (const [host, t] of state.lastAgent)
        if (!sent.lastAgent.has(host) && t >= now - 1_200_000 - extra) sent.lastAgent.set(host, t);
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
        return;
      }
      check("conflict" in reply && reply.conflict === true);
      return 0;
    }
    async function run() {
      guard();
      ticket = decide(empty, { ...input, now: Date.now(), maxWaitMs: deadline - performance.now() }).ticket;
      if (!ticket) return;
      const prior = [...queue].filter(([p]) => p.hits.some((r) => ticket!.hits.includes(r)));
      if (prior.length) {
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
      guard();
    } catch (error) {
      const e = failure(error);
      record(e.code === "LIMIT" ? "stop" : "error", Date.now(), e.code);
      throw e;
    } finally {
      clearTimeout(timer);
      clearTimeout(sleep!);
      controller.abort();
      if (ticket) queue.delete(ticket);
    }
  }
  return { admit, events: () => structuredClone(events) };
}
