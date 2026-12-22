import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPace, memoryStore, PaceError, type StateStore } from "../src/engine-api.js";

const identity = "work";
const key = "identity/work/pace";
const url = "https://example.com/items/abc123?q=private";
const rule = { match: "example.com", limit: 1, window: "1s" };
const budgets = { budgets: [rule] };
const make = (store = memoryStore()) => createPace({ store, identity, budgets });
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
  const writers = [-100, 100].map((offset) => ({
    offset,
    pace: createPace({ store, identity, budgets: { budgets: rules } }),
  }));
  let seed = 37;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  let real = 10000;
  const all: number[] = [],
    items: number[] = [];
  for (let i = 0; i < 400; i++) {
    const { offset, pace } = writers[Math.floor(random() * 2)]!;
    real += Math.floor(random() * 400);
    vi.setSystemTime(real + offset);
    const item = random() < 0.5;
    const sent = pace.admit(item ? url : "https://example.com/");
    await vi.runAllTimersAsync();
    await sent;
    real = Date.now() - offset;
    all.push(real);
    if (item) items.push(real);
    expect(all.filter((t) => t > real - 1000).length).toBeLessThanOrEqual(4);
    expect(items.filter((t) => t > real - 2000).length).toBeLessThanOrEqual(2);
  }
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
  expect(await sent).toEqual(Array.from({ length: 8 }, (_, i) => 10000 + i * 1200));
  expect(put.mock.calls.filter((c) => c[2].ifVersion === null)).toHaveLength(8);
});
it("holds in order without booking ahead", async () => {
  const store = memoryStore(),
    pace = make(store);
  await pace.admit(url);
  const order: number[] = [];
  const jobs = [1, 2].map((i) => pace.admit(url).then(() => order.push(i)));
  await vi.advanceTimersByTimeAsync(1199);
  expect((await store.get(key))?.version).toBe("1");
  await vi.advanceTimersByTimeAsync(1201);
  await Promise.all(jobs);
  expect(order).toEqual([1, 2]);
  expect(pace.events()[0]).toMatchObject({ type: "hold", at: 10000 });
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
  await expect(make(store).admit(url, { agent: true })).rejects.toMatchObject({ code: "TIMEOUT" });
  await expect(createPace({ store, identity: "other", budgets }).admit(url)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(put).toHaveBeenCalledTimes(8);
});
it.each(["get", "put"] as const)("fails on %s errors", async (op) => {
  const store = memoryStore();
  vi.spyOn(store, op).mockRejectedValue(new Error());
  await expect(make(store).admit(url)).rejects.toMatchObject({ code: "STORE" });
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
it("only stops marked traffic and keeps the last 100 local events", async () => {
  const store = memoryStore(),
    budgets = { default: { interval: "1s" } };
  const pace = createPace({ identity, store, budgets, isAgent: (r) => r.url === url });
  await pace.admit(url);
  for (let i = 1; i <= 101; i++) {
    vi.advanceTimersByTime(1);
    await expect(pace.admit(url)).rejects.toMatchObject({ code: "TIMEOUT" });
  }
  expect(pace.events()).toHaveLength(100);
  expect(pace.events()[0]).toMatchObject({ type: "stop", at: 10002 });
  await pace.admit(url, { agent: false });
  await createPace({ identity, store, budgets }).admit(url);
});
it("stores only rule ids, times and hosts", async () => {
  const store = memoryStore();
  await createPace({
    identity,
    store,
    budgets: { budgets: [{ ...rule, match: "example.com/items/abc123" }], default: { interval: "1s" } },
  }).admit(url, { agent: true });
  const { log, agent } = JSON.parse((await store.get(key))!.value);
  expect(Object.keys(log)).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  expect(Object.values(log)).toEqual([[10000]]);
  expect(agent).toEqual({ "example.com": 10000 });
  expect((await store.get(key))!.value).toBe(JSON.stringify({ log, agent }));
});
it("checks keys, JSON, state and byte size on both sides", async () => {
  const store = memoryStore();
  for (const id of ["", "..", "a/b", "a".repeat(257)]) {
    expect(() => createPace({ store, identity: id, budgets })).toThrow(PaceError);
    await expect(store.get(`identity/${id}/pace`)).rejects.toMatchObject({ code: "STORE" });
  }
  for (const value of ["{", "{}", '{"log":{},"agent":{"a/b":1}}', JSON.stringify("é".repeat(4194304))]) {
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
  await expect(memoryStore().put(key, JSON.stringify({ log, agent: {} }), { ifVersion: null })).rejects.toMatchObject({
    code: "STORE",
  });
});
it("lets a different rule proceed while one waits", async () => {
  const pace = createPace({
    identity,
    store: memoryStore(),
    budgets: { budgets: [rule, { ...rule, match: "other.test" }] },
  });
  await pace.admit(url);
  const held = pace.admit(url);
  await pace.admit("https://other.test");
  expect(Date.now()).toBe(10000);
  await vi.advanceTimersByTimeAsync(1200);
  await held;
});
