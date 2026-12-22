import { createHash } from "node:crypto";
import { isValidIdentityId } from "./ids.js";
import { compile, decide, MAX_HOLD_MS, release, type Reservation } from "./pace-core.js";
import { type PaceSettings, paceProblems } from "./pace.js";

type Write = { version: string } | { conflict: true };
type Entry = { value: string; version: string };
export interface StateStore {
  get(key: string): Promise<Entry | undefined>;
  put(key: string, value: string, opts: { ifVersion: string | null }): Promise<Write>;
  list(prefix: string): AsyncIterable<string>;
}

export class PaceError extends Error {
  constructor(readonly code: "STORE" | "CONFLICT" | "TIMEOUT" | "CLOSED") {
    super(code);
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
  const data = JSON.parse(value) as { log: Record<string, number[]>; agent: Record<string, number> };
  const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v);
  check(record(data) && Object.keys(data).length === 2 && record(data.log) && record(data.agent));
  const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
  for (const [id, a] of Object.entries(data.log))
    check(/^[a-f0-9]{64}$/.test(id) && Array.isArray(a) && a.every((n, i) => time(n) && (!i || n >= a[i - 1]!)));
  for (const [host, t] of Object.entries(data.agent))
    check(host && new URL(`http://${host}`).hostname === host && time(t));
  return { log: new Map(Object.entries(data.log)), lastAgent: new Map(Object.entries(data.agent)) };
}

export function memoryStore(): StateStore {
  const map = new Map<string, Entry>();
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
      } catch {
        throw new PaceError("STORE");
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

type Options = {
  store: StateStore;
  identity: string;
  budgets: PaceSettings;
  isAgent?: (request: { url: string; method: string; resourceType: string }) => boolean;
};
export function createPace({ store, identity, budgets, isAgent }: Options) {
  const key = `identity/${identity}/pace`;
  validate(key);
  const problems: string[] = [];
  paceProblems(budgets, "chrome", problems);
  check(typeof identity === "string" && budgets && !problems.length);
  const plan = compile(budgets);
  // Matching uses the compiled host and path. Only the log key needs an opaque id.
  for (const rule of plan.rules) {
    rule.windowMs += 200;
    rule.match = createHash("sha256").update(rule.match).digest("hex");
  }
  if (plan.gapMs) {
    plan.jitter *= plan.gapMs / (plan.gapMs + 200);
    plan.gapMs += 200;
  }

  const log = new Map(plan.rules.map((r) => [r.match, [] as number[]]));
  const empty = { log, lastAgent: new Map<string, number>(), pending: new Set<Reservation>() };
  const queue = new Map<Reservation, Promise<void>>();
  const events: { type: "hold" | "stop" | "error"; at: number }[] = [];
  async function admit(url: string, { signal, agent: flag }: { signal?: AbortSignal; agent?: boolean } = {}) {
    const at = Date.now(),
      deadline = performance.now() + MAX_HOLD_MS;
    function record(type: (typeof events)[number]["type"]) {
      events.push({ type, at });
      if (events.length > 100) events.shift();
    }
    let sleep: ReturnType<typeof setTimeout>;
    let ticket: Reservation | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MAX_HOLD_MS);
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const cancel = new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
    function guard() {
      if (signal?.aborted) throw new PaceError("CLOSED");
      if (stop.aborted || performance.now() >= deadline) throw new PaceError("TIMEOUT");
    }
    async function run() {
      guard();
      const agent = flag ?? isAgent?.({ url, method: "GET", resourceType: "fetch" }) ?? false;
      const input = { url, agent, plan, random: Math.random, deadline, maxWaitMs: agent ? 0 : MAX_HOLD_MS };
      ticket = decide(empty, { ...input, now: at }).ticket;
      if (!ticket) return;
      // Wait only for earlier calls sharing a rule or site. No local ticket goes into the store.
      const prior = [...queue].filter(
        ([p]) => p.hits.some((r) => ticket!.hits.includes(r)) || (p.site && p.site === ticket!.site),
      );
      if (prior.length) {
        if (agent) throw new PaceError("TIMEOUT");
        record("hold");
        await Promise.allSettled(prior.map(([, p]) => p));
      }
      for (let conflicts = 0; conflicts < 8; ) {
        guard();
        const entry = await store.get(key);
        guard();
        check(entry === undefined || typeof entry.version === "string");
        const state = entry ? { ...empty, ...decode(entry.value) } : empty;
        check(state.log.size === log.size && plan.rules.every((r) => state.log.has(r.match)));
        const now = Date.now();
        const result = decide(state, { ...input, now });
        if (result.decision === "stop" || !result.ticket) throw new PaceError("TIMEOUT");
        if (result.decision === "wait") {
          record("hold");
          await new Promise<void>((resolve) => {
            sleep = setTimeout(resolve, Math.ceil(result.ticket!.at - now));
          });
          continue;
        }
        const sent = release(result.state, now, [result.ticket]);
        const value = JSON.stringify({ log: Object.fromEntries(sent.log), agent: Object.fromEntries(sent.lastAgent) });
        check(fits(value));
        guard();
        const reply = await store.put(key, value, { ifVersion: entry?.version ?? null });
        if ("version" in reply && typeof reply.version === "string" && !("conflict" in reply)) return;
        check("conflict" in reply && reply.conflict === true);
        conflicts++;
      }
      throw new PaceError("CONFLICT");
    }
    try {
      const job = Promise.race([run(), cancel]);
      if (ticket) queue.set(ticket, job);
      await job;
      guard();
    } catch (error) {
      const failure = error instanceof PaceError ? error : new PaceError("STORE");
      record(failure.code === "TIMEOUT" ? "stop" : "error");
      throw failure;
    } finally {
      clearTimeout(timer);
      clearTimeout(sleep!);
      controller.abort();
      if (ticket) queue.delete(ticket);
    }
  }
  return { admit, events: () => structuredClone(events) };
}
