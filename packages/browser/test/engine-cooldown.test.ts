import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPace, memoryStore, PaceError, type StateStore } from "../src/engine-api.js";

const settings = { budgets: [{ match: "example.com", limit: 100, window: "1s" }] };
const make = (store: StateStore = memoryStore(), maxWriteMs?: number) =>
  createPace({ store, identity: "work", settings, maxWriteMs });
const minute = 60_000;
beforeEach(() => {
  vi.useFakeTimers({ now: 10000 });
});
afterEach(() => {
  vi.useRealTimers();
});

it("refuses a cooling site at once, for every worker on the store, until it ends", async () => {
  const store = memoryStore();
  const [a, b] = [make(store), make(store)];
  const cool = await a.coolDown("https://app.example.com/login", { forMs: 10 * minute, reason: "block page" });
  expect(cool).toEqual({
    site: "example.com",
    since: new Date(10000).toISOString(),
    until: new Date(10000 + 10 * minute).toISOString(),
    reason: "block page",
  });
  const refused = await b.admit("https://www.example.com/").catch((e: PaceError) => e);
  expect(refused).toBeInstanceOf(PaceError);
  expect(refused).toMatchObject({ code: "COOLING", site: "example.com", until: cool.until });
  expect(b.events().map((e) => e.type)).toEqual(["refused"]);
  expect(await b.cooling("http://example.com/")).toEqual(cool);
  vi.setSystemTime(10000 + 10 * minute);
  expect(await b.cooling("http://example.com/")).toBeUndefined();
  await b.admit("https://www.example.com/");
});

it("keys on the site: a subdomain shares it, an IP or localhost is its own, a public suffix is not one", async () => {
  const pace = make();
  const site = async (url: string) => (await pace.coolDown(url, { forMs: 1000, reason: "" })).site;
  expect(await site("https://a.b.example.co.uk/")).toBe("example.co.uk");
  expect(await site("http://127.0.0.1:8080/")).toBe("127.0.0.1");
  expect(await site("http://localhost/")).toBe("localhost");
  expect(await pace.cooling("https://example.co.uk/")).toMatchObject({ site: "example.co.uk" });
  expect(await pace.cooling("https://other.co.uk/")).toBeUndefined();
});

it("extends with a new since, never shortens, and ends only the cool-down a since names", async () => {
  const pace = make();
  const first = await pace.coolDown("https://example.com/", { forMs: 10 * minute, reason: "one" });
  expect(await pace.coolDown("https://example.com/", { forMs: minute, reason: "short" })).toEqual(first);
  vi.setSystemTime(20000);
  const second = await pace.coolDown("https://example.com/", { forMs: 20 * minute, reason: "two" });
  expect(second.since).not.toBe(first.since);
  expect(await pace.endCoolDown(first.site, first.since)).toBe(false);
  expect(await pace.cooling("https://example.com/")).toEqual(second);
  expect(await pace.endCoolDown("www.example.com", second.since)).toBe(true);
  expect(await pace.cooling("https://example.com/")).toBeUndefined();
  expect(pace.events().map((e) => e.type)).toEqual(["cool", "cool", "cool", "end"]);
});

it("refuses a URL whose host names no site in admit too", async () => {
  await expect(make().admit("http://./")).rejects.toThrow(TypeError);
});

it("throws synchronously on bad input", () => {
  const pace = make();
  for (const forMs of [999, 86_400_001, 1500.5])
    expect(() => pace.coolDown("https://example.com/", { forMs, reason: "" })).toThrow(TypeError);
  expect(() => pace.coolDown("https://example.com/", { forMs: 1000, reason: "x".repeat(201) })).toThrow(TypeError);
  expect(() => pace.coolDown("wss://example.com/", { forMs: 1000, reason: "" })).toThrow(/got wss:/);
  expect(() => pace.cooling("not a url")).toThrow(/does not parse/);
  for (const host of [".", "0.."])
    expect(() => pace.coolDown(`http://${host}/`, { forMs: 1000, reason: "" })).toThrow(/names a site/);
  expect(() => pace.endCoolDown("example.com", "yesterday")).toThrow(TypeError);
});

it("rejects a cool-down the store did not take, and never counts it as stored", async () => {
  const store = memoryStore();
  const failing = make({ ...store, put: async () => Promise.reject(new Error("down")) });
  await expect(failing.coolDown("https://example.com/", { forMs: 1000, reason: "" })).rejects.toMatchObject({
    code: "STORE",
  });
  const late = make({ ...store, put: async (...args) => (vi.advanceTimersByTime(600), store.put(...args)) }, 500);
  await expect(late.coolDown("https://example.com/", { forMs: 1000, reason: "" })).rejects.toMatchObject({
    code: "STORE",
  });
  const losing = make({ ...store, put: async () => ({ conflict: true as const }) });
  await expect(losing.coolDown("https://example.com/", { forMs: 1000, reason: "" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  // The late write did land: the store holds it, and a reader sees the site cooling.
  expect(await make(store).cooling("https://example.com/")).toBeDefined();
});

it("refuses a paced URL at once, even behind an earlier call that holds", async () => {
  const store = memoryStore();
  const paced = { budgets: [{ match: "example.com", limit: 1, window: "3s" }] };
  const [a, b] = [0, 1].map(() => createPace({ store, identity: "work", settings: paced }));
  await a!.admit("https://example.com/one");
  const waiting = a!.admit("https://example.com/two").catch((e: PaceError) => e);
  await vi.advanceTimersByTimeAsync(10);
  await b!.coolDown("https://example.com/", { forMs: minute, reason: "block page" });
  // A new call on the instance whose earlier call holds is refused without waiting for it.
  await expect(a!.admit("https://example.com/three")).rejects.toMatchObject({ code: "COOLING" });
  // The waiting call is refused at its next attempt, once its window (widened by 700 ms) has passed.
  await vi.advanceTimersByTimeAsync(4000);
  expect(await waiting).toMatchObject({ code: "COOLING", site: "example.com" });
});

it("reads a stored host this build would key otherwise, and prunes what ended", async () => {
  const store = memoryStore();
  const value = JSON.stringify({ v: 1, sites: { "www.example.com": { since: 0, until: 5000, reason: "" } } });
  expect("version" in (await store.put("identity/work/cooldown", value, { ifVersion: null }))).toBe(true);
  const pace = make(store);
  await pace.admit("https://example.org/");
  await pace.coolDown("https://example.net/", { forMs: 1000, reason: "" });
  expect(Object.keys(JSON.parse((await store.get("identity/work/cooldown"))!.value).sites)).toEqual(["example.net"]);
});
