import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPace, memoryStore, type StateStore } from "../src/engine-api.js";

const identity = "work";
const key = "identity/work/pace";
const url = "https://example.com/items/abc123?q=private";
const rule = { match: "example.com", limit: 1, window: "1s" };
const settings = { budgets: [rule] };
const make = (store = memoryStore()) => createPace({ store, identity, settings });
beforeEach(() => {
  vi.useFakeTimers({ now: 10000 });
});
afterEach(() => {
  vi.useRealTimers();
});

it("respects both sliding windows across two skewed clocks", async () => {
  const store = memoryStore();
  const rules = [
    { ...rule, limit: 4 },
    { match: "example.com/items/*", limit: 2, window: "2s" },
  ];
  let seed = 37;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.floor(random() * ms)));
  const writers = [-100, 100].map((offset) =>
    createPace({
      identity,
      settings: { budgets: rules },
      maxWriteMs: 100,
      store: {
        ...store,
        async get(k) {
          await delay(40);
          vi.setSystemTime(10000 + performance.now() + offset);
          return store.get(k);
        },
        async put(...args) {
          await delay(130);
          return store.put(...args);
        },
      },
    }),
  );
  const all: number[] = [],
    items: number[] = [];
  let late = 0;
  for (let i = 0; i < 50; i++) {
    const batch = Promise.all(
      Array.from({ length: 8 }, async (_, j) => {
        const item = random() < 0.5;
        try {
          await writers[j % 2]!.admit(item ? url : "https://example.com/");
        } catch (error) {
          expect(error).toMatchObject({ code: "STORE", message: "the store answered too late" });
          late++;
          return;
        }
        const sent = performance.now();
        all.push(sent);
        if (item) items.push(sent);
        expect(all.filter((t) => t > sent - 1000).length).toBeLessThanOrEqual(4);
        expect(items.filter((t) => t > sent - 2000).length).toBeLessThanOrEqual(2);
      }),
    );
    await vi.runAllTimersAsync();
    await batch;
  }
  expect(late).toBeGreaterThan(0);
  expect(all.length).toBeGreaterThan(250);
});

it("refuses a URL it would not count", async () => {
  const store = memoryStore();
  const pace = createPace({ store, identity, settings });
  const keys = async () => {
    const out: string[] = [];
    for await (const k of store.list("")) out.push(k);
    return out;
  };
  await expect(pace.admit("wss://example.com/")).rejects.toThrow(TypeError);
  await expect(pace.admit("wss://example.com/")).rejects.toThrow(/got wss:/);
  await expect(pace.admit("not a url")).rejects.toThrow(TypeError);
  expect(await keys()).toEqual([]);
  expect(pace.events()).toEqual([]);
  await pace.admit(url);
  expect(await keys()).toEqual([key]);
});

it("settles eight competing creates and writes within one bound", async () => {
  const store = memoryStore();
  const put = vi.spyOn(store, "put");
  const sent = Promise.all(
    Array.from({ length: 8 }, () =>
      make(store)
        .admit(url)
        .then(() => Date.now()),
    ),
  );
  await vi.advanceTimersByTimeAsync(60000);
  expect(await sent).toEqual(Array.from({ length: 8 }, (_, i) => 10000 + i * 1700));
  expect(put.mock.calls.filter((c) => c[2].ifVersion === null)).toHaveLength(8);
});
it("holds in order without booking ahead", async () => {
  const store = memoryStore(),
    pace = make(store);
  await pace.admit(url);
  const order: number[] = [];
  const jobs = [1, 2].map((i) => pace.admit(url).then(() => order.push(i)));
  await vi.advanceTimersByTimeAsync(1699);
  expect((await store.get(key))?.version).toBe("1");
  await vi.advanceTimersByTimeAsync(1701);
  await Promise.all(jobs);
  expect(order).toEqual([1, 2]);
  expect(pace.events().filter((e) => e.type === "hold")).toHaveLength(2);
  expect(pace.events()[1]).toMatchObject({ type: "hold", at: 10000 });
});
it("rejects stale versions and lists only matching keys", async () => {
  const store = memoryStore();
  await make(store).admit(url);
  const { value } = (await store.get(key))!;
  for (const ifVersion of [null, "stale"])
    expect(await store.put(key, value, { ifVersion })).toEqual({ conflict: true });
  const keys = [];
  for await (const k of store.list("identity/w")) keys.push(k);
  expect(keys).toEqual([key]);
});
it("retries a conflict and gives up on the eighth conflict", async () => {
  const store = memoryStore();
  const put = vi.spyOn(store, "put").mockResolvedValueOnce({ conflict: true });
  await make(store).admit(url);
  expect(put).toHaveBeenCalledTimes(2);
  put.mockClear().mockResolvedValue({ conflict: true });
  await expect(createPace({ store, identity: "other", settings }).admit(url)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(put).toHaveBeenCalledTimes(8);
});
it.each(["get", "put"] as const)("fails on %s errors", async (op) => {
  const store = memoryStore();
  const cause = new Error();
  vi.spyOn(store, op).mockRejectedValue(cause);
  await expect(make(store).admit(url)).rejects.toMatchObject({ code: "STORE", cause });
});
it("does not retry a lost acknowledgement", async () => {
  const store = memoryStore();
  const pace = make({
    ...store,
    async put(...args) {
      await store.put(...args);
      throw Error();
    },
  });
  await expect(pace.admit(url)).rejects.toMatchObject({ code: "STORE" });
  expect((await store.get(key))?.version).toBe("1");
});
it.each(["get", "put"] as const)("bounds a hung %s", async (op) => {
  const store = memoryStore();
  vi.spyOn(store, op).mockImplementation(() => new Promise<never>(() => {}));
  const result = expect(make(store).admit(url)).rejects.toMatchObject({ code: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(60000);
  await result;
});
it("cancels a hold and never writes later", async () => {
  const store = memoryStore(),
    pace = make(store),
    controller = new AbortController();
  await pace.admit(url);
  const result = expect(pace.admit(url, { signal: controller.signal })).rejects.toMatchObject({ code: "CLOSED" });
  await vi.advanceTimersByTimeAsync(1);
  controller.abort();
  await result;
  await vi.advanceTimersByTimeAsync(60000);
  expect((await store.get(key))?.version).toBe("1");
});
it("keeps the last 100 local events", async () => {
  const pace = createPace({ identity, store: memoryStore(), settings: { budgets: [{ ...rule, limit: 1000 }] } });
  for (let i = 0; i <= 100; i++) {
    await pace.admit(url);
    vi.advanceTimersByTime(1);
  }
  expect(pace.events()).toHaveLength(100);
  expect(pace.events()[0]).toMatchObject({ type: "admit", at: 10001 });
});
it("refuses the agent's interval, which this entry does not use", () => {
  expect(() =>
    createPace({ identity, store: memoryStore(), settings: { default: { interval: "1s" } } as never }),
  ).toThrow(TypeError);
});
it("stores only rule ids, times and hosts", async () => {
  const store = memoryStore();
  await createPace({
    identity,
    store,
    settings: { budgets: [{ ...rule, match: "example.com/items/abc123" }] },
  }).admit(url);
  const { log, agent } = JSON.parse((await store.get(key))!.value);
  expect(Object.keys(log)).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  expect(Object.values(log)).toEqual([[10000]]);
  expect(agent).toEqual({});
  expect((await store.get(key))!.value).toBe(JSON.stringify({ v: 1, w: 500, log, agent }));
});
it("checks keys, JSON, state and byte size on both sides", async () => {
  const store = memoryStore();
  for (const id of ["", "..", "a/b", "a".repeat(257)]) {
    expect(() => createPace({ store, identity: id, settings })).toThrow(TypeError);
    await expect(store.get(`identity/${id}/pace`)).rejects.toMatchObject({ code: "STORE" });
  }
  for (const value of ["{", "{}", '{"v":1,"log":{},"agent":{"a/b":1}}', JSON.stringify("é".repeat(4194304))]) {
    await expect(store.put(key, value, { ifVersion: null })).rejects.toMatchObject({ code: "STORE" });
    const bad: StateStore = { ...store, get: async () => ({ value, version: "x" }) };
    const pace = make(bad);
    await expect(pace.admit(url)).rejects.toMatchObject({ code: "STORE" });
    expect(pace.events()[0]?.type).toBe("error");
  }
});

it("never writes after a late read or a pre-aborted call", async () => {
  const store = memoryStore();
  const put = vi.spyOn(store, "put");
  const get = vi
    .spyOn(store, "get")
    .mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(undefined), 61000)));
  const pace = make(store);
  await expect(pace.admit(url, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "CLOSED" });
  expect(get).not.toHaveBeenCalled();
  const expired = expect(pace.admit(url)).rejects.toMatchObject({ code: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(62000);
  await expired;
  expect(put).not.toHaveBeenCalled();
});
it("rejects an uncertain reply and a malformed log", async () => {
  const store = memoryStore();
  vi.spyOn(store, "put").mockResolvedValue({} as { version: string });
  await expect(make(store).admit(url)).rejects.toMatchObject({ code: "STORE" });
  const log = { ["a".repeat(64)]: [12, 1] };
  await expect(
    memoryStore().put(key, JSON.stringify({ v: 1, log, agent: {} }), { ifVersion: null }),
  ).rejects.toMatchObject({
    code: "STORE",
  });
});
it("lets a different rule proceed while one waits", async () => {
  const pace = createPace({
    identity,
    store: memoryStore(),
    settings: { budgets: [rule, { ...rule, match: "other.test" }] },
  });
  await pace.admit(url);
  const held = pace.admit(url);
  await pace.admit("https://other.test");
  expect(Date.now()).toBe(10000);
  await vi.advanceTimersByTimeAsync(1700);
  await held;
});
it("serializes unrelated writes", async () => {
  const budgets = Array.from({ length: 20 }, (_, i) => ({ ...rule, match: `s${i}.test`, limit: 100 }));
  const store = memoryStore(),
    put = vi.spyOn(store, "put");
  const pace = createPace({ identity, store, settings: { budgets } });
  await Promise.all(budgets.map((b) => pace.admit(`https://${b.match}`)));
  expect(put).toHaveBeenCalledTimes(20);
});
it("shares added and removed rules, preserving normalized matches and long windows", async () => {
  const store = memoryStore(),
    other = { ...rule, match: "other.test" },
    long = { ...rule, window: "24h" };
  const worker = (...budgets: (typeof rule)[]) => createPace({ identity, store, settings: { budgets } });
  const log = async () => Object.values(JSON.parse((await store.get(key))!.value).log);
  const a = worker(long),
    b = worker(other);
  await a.admit(url);
  await worker(long, other).admit("https://other.test");
  expect(await log()).toHaveLength(2);
  await expect(worker({ ...long, match: " EXAMPLE.COM " }).admit(url)).rejects.toMatchObject({ code: "LIMIT" });
  vi.advanceTimersByTime(3600000);
  await b.admit("https://other.test");
  expect(await log()).toEqual([[10000], [3610000]]);
  await expect(a.admit(url)).rejects.toMatchObject({ code: "LIMIT" });
  vi.advanceTimersByTime(86400000);
  await b.admit("https://other.test");
  expect(await log()).toHaveLength(1);
});
it("cleans idle rules, and keeps other workers' site times as long as any worker may use them", async () => {
  const store = memoryStore(),
    pace = createPace({ identity, store, settings: { budgets: [rule, { ...rule, match: "other.test" }] } });
  const agent = { "example.com": 10000 };
  await store.put(key, JSON.stringify({ v: 1, w: 500, log: {}, agent }), { ifVersion: null });
  await pace.admit(url);
  vi.advanceTimersByTime(1701);
  await pace.admit("https://other.test");
  let data = JSON.parse((await store.get(key))!.value);
  // A worker may use an interval up to 10 min with 100 % jitter.
  expect(data.agent).toEqual(agent);
  expect(Object.keys(data.log)).toHaveLength(1);
  // Kept until 20 min plus the margin (200 ms + w) past its time, and no longer.
  vi.setSystemTime(10000 + 1_200_700);
  await pace.admit("https://other.test");
  data = JSON.parse((await store.get(key))!.value);
  expect(data.agent).toEqual(agent);
  vi.setSystemTime(10000 + 1_200_701 + 2000);
  await pace.admit("https://other.test");
  data = JSON.parse((await store.get(key))!.value);
  expect(data.agent).toEqual({});
});
it("leaves newer data unchanged", async () => {
  const value = '{"v":2, "log":{}, "agent":{}}';
  const store = memoryStore(),
    put = vi.spyOn(store, "put");
  const entry = { value, version: "x" };
  vi.spyOn(store, "get").mockResolvedValue(entry);
  await expect(make(store).admit(url)).rejects.toMatchObject({
    code: "STORE",
    message: expect.stringContaining("stored by a newer version: v2"),
  });
  expect(put).not.toHaveBeenCalled();
  expect((await store.get(key))!.value).toBe(value);
});
it("omits paths and queries from events and state", async () => {
  const store = memoryStore(),
    pace = make(store);
  await pace.admit("https://example.com/a/123?token=secret");
  expect(pace.events()[0]).toMatchObject({
    type: "admit",
    at: 10000,
    host: "example.com",
    rule: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(JSON.stringify(pace.events()) + (await store.get(key))!.value).not.toMatch(/secret|token|\/a\/123/);
});
it("reports settings problems synchronously", () => {
  const invalid = () =>
    createPace({ identity, store: memoryStore(), settings: { budgets: [{ ...rule, limit: 0, window: "48h" }] } });
  expect(invalid).toThrow(TypeError);
  expect(invalid).toThrow(/limit.*window/s);
  for (const maxWriteMs of [49, 10001, NaN])
    expect(() => createPace({ identity, store: memoryStore(), settings, maxWriteMs })).toThrow(TypeError);
});
it("uses the remaining time after a slow read", async () => {
  const store = memoryStore();
  const pace = make({
    ...store,
    async get(k) {
      await new Promise((resolve) => setTimeout(resolve, 59000));
      return store.get(k);
    },
  });
  const pending = expect(pace.admit(url)).rejects.toMatchObject({ code: "LIMIT" });
  await vi.advanceTimersByTimeAsync(58900);
  await make(store).admit(url);
  await vi.advanceTimersByTimeAsync(100);
  await pending;
  expect(pace.events().at(-1)).toMatchObject({ type: "stop", code: "LIMIT" });
});
it("spends the slot on a late acknowledgement", async () => {
  const store = memoryStore();
  const pace = make({
    ...store,
    async put(...args) {
      const reply = await store.put(...args);
      await new Promise((resolve) => setTimeout(resolve, 501));
      return reply;
    },
  });
  const pending = expect(pace.admit(url)).rejects.toMatchObject({
    code: "STORE",
    message: "the store answered too late",
  });
  await vi.advanceTimersByTimeAsync(501);
  await pending;
  expect(pace.events()).toMatchObject([{ type: "error", code: "STORE" }]);
  expect(Object.values(JSON.parse((await store.get(key))!.value).log)).toEqual([[10000]]);
});
const hop = (n: number, fn: () => void): void => void (n ? queueMicrotask(() => hop(n - 1, fn)) : fn());
it("a call that records admit always resolves, wherever the signal aborts around the write", async () => {
  // The caller gives up 0 to 40 microtasks after the store answers. A call that records admit
  // resolves with that single event; a rejection never records it. An abort that lands while the
  // write is in flight can still reject with the time counted, as the docs say of CLOSED.
  for (let n = 0; n <= 40; n++) {
    const store = memoryStore();
    const ac = new AbortController();
    const pace = make({
      ...store,
      async put(...args) {
        const reply = await store.put(...args);
        hop(n, () => ac.abort());
        return reply;
      },
    });
    const settled = await pace.admit(url, { signal: ac.signal }).then(
      () => "resolved",
      (e: { code: string }) => e.code,
    );
    const types = pace.events().map((e) => e.type);
    if (settled === "resolved") expect(types, `abort after ${n}`).toEqual(["admit"]);
    else {
      expect(settled, `abort after ${n}`).toBe("CLOSED");
      expect(types, `abort after ${n}`).not.toContain("admit");
    }
  }
});
it("resolves when the signal aborts as the acknowledgement is read", async () => {
  // The abort lands inside admit, after the store answered: the call must resolve, not reject.
  const store = memoryStore();
  const ac = new AbortController();
  const pace = make({
    ...store,
    async put(...args) {
      const reply = await store.put(...args);
      if (!("version" in reply)) return reply;
      const { version } = reply;
      return {
        get version() {
          ac.abort();
          return version;
        },
      };
    },
  });
  await expect(pace.admit(url, { signal: ac.signal })).resolves.toBeUndefined();
  expect(ac.signal.aborted).toBe(true);
  expect(pace.events().map((e) => e.type)).toEqual(["admit"]);
});
it("preserves both histories when workers alternate disjoint rules", async () => {
  const store = memoryStore();
  const worker = (match: string) =>
    createPace({ identity, store, settings: { budgets: [{ ...rule, match, limit: 2 }] } });
  const a = worker("example.com"),
    b = worker("other.test");
  for (let i = 0; i < 2; i++) {
    await a.admit(url);
    await b.admit("https://other.test");
  }
  expect(Object.values(JSON.parse((await store.get(key))!.value).log)).toEqual([
    [10000, 10000],
    [10000, 10000],
  ]);
});
it("widens by the slowest write any worker allows", async () => {
  const store = memoryStore();
  await createPace({ identity, store, settings, maxWriteMs: 2000 }).admit(url);
  const quick = createPace({ identity, store, settings, maxWriteMs: 50 });
  let done = false;
  const held = quick.admit(url).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(3199);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(2);
  await held;
  expect(JSON.parse((await store.get(key))!.value).w).toBe(2000);
});
it("frees the instance once a call on a store that never answers has expired", async () => {
  const store = memoryStore();
  vi.spyOn(store, "get").mockImplementationOnce(() => new Promise(() => {}));
  const pace = createPace({ identity, store, settings: { budgets: [rule, { ...rule, match: "other.test" }] } });
  const stuck = expect(pace.admit(url)).rejects.toMatchObject({ code: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(60001);
  await stuck;
  await pace.admit("https://other.test");
});
it("counts one match over different windows apart", async () => {
  const store = memoryStore();
  await createPace({ identity, store, settings }).admit(url);
  await createPace({ identity, store, settings: { budgets: [{ ...rule, window: "10s" }] } }).admit(url);
  expect(Object.keys(JSON.parse((await store.get(key))!.value).log)).toHaveLength(2);
});
