import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PaceGate } from "../src/pace-gate.js";
import type { PaceSettings } from "../src/pace.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
let now: number;
let file: string;
beforeEach(() => {
  sb = sandbox();
  now = Date.UTC(2026, 0, 1);
  file = `${sb.home}/state/pace.json`;
});
afterEach(() => sb.cleanup());

const gate = (pace: PaceSettings, random = () => 0.5) => new PaceGate(pace, file, () => now, random);
const at = (g: PaceGate, url: string, agent = false) => {
  const slot = g.reserve(url, agent);
  if (slot?.taken && slot.at === now) g.release(slot);
  return slot && { wait: slot.at - now, taken: slot.taken, why: slot.why };
};

describe("the pace gate", () => {
  it("lets a budget's requests go until its window is full, then gives the slot the oldest one frees", () => {
    const g = gate({ budgets: [{ match: "example.com/search/*", limit: 2, window: "10s" }] });
    expect(at(g, "https://example.com/search/a?q=1")).toMatchObject({ wait: 0, taken: true });
    now += 4_000;
    expect(at(g, "https://example.com/search/b")).toMatchObject({ wait: 0, taken: true });
    now += 4_000;
    const why = "budget example.com/search/* allows 2 per 10s";
    expect(at(g, "https://example.com/search/c")).toEqual({ wait: 2_000, taken: true, why });
    // The held one counts at its slot: the next waits for the second one, in order.
    expect(at(g, "https://example.com/search/d")).toMatchObject({ wait: 6_000, taken: true });
    now += 12_000;
    expect(at(g, "https://example.com/search/e")).toMatchObject({ wait: 0, taken: true });
    // A path is matched as the URL parser writes it, its escapes in capitals on both sides.
    const cafe = gate({ budgets: [{ match: "example.com/caf%c3%a9/*", limit: 9, window: "1m" }] });
    for (const path of ["/caf%C3%A9/x", "/café/y", "/caf%c3%a9/z"])
      expect(at(cafe, `https://example.com${path}`)).toBeDefined();
    // A slot given back is found the same way.
    const one = gate({ budgets: [{ match: "example.com/café/*", limit: 1, window: "1m" }] });
    one.unreserve("https://example.com/caf%c3%a9/x", one.reserve("https://example.com/caf%c3%a9/x", false)!);
    expect(at(one, "https://example.com/caf%c3%a9/y")).toMatchObject({ wait: 0, taken: true });
    const bar = gate({ budgets: [{ match: "example.com/a|b", limit: 9, window: "1m" }] });
    for (const path of ["/a%7Cb", "/a%7cb", "/a|b"]) expect(at(bar, `https://example.com${path}`)).toBeDefined();
    for (const other of ["https://example.com/other", "https://www.example.com/search/a"])
      expect(at(g, other)).toBeUndefined();
    // A held request that never went gives its slot back, and the agent's last one stays its last.
    const p = gate({ budgets: [{ match: "example.com/p", limit: 1, window: "10s" }], default: { interval: "4s" } });
    expect(at(p, "https://example.com/p", true)).toMatchObject({ wait: 0 });
    p.unreserve("https://example.com/p", p.reserve("https://example.com/p", true)!);
    expect([at(p, "https://example.com/q", true)?.wait, at(p, "https://example.com/p")?.wait]).toEqual([4_000, 10_000]);
    // The agent's first on a site given back leaves it none; one given back before a later one leaves the later.
    now += 5000;
    const q = gate({ default: { interval: "4s" } });
    q.unreserve("https://example.com/q", q.reserve("https://example.com/q", true)!);
    const first = q.reserve("https://example.com/q", true)!;
    q.reserve("https://example.com/q", true);
    q.unreserve("https://example.com/q", first);
    expect([first.at - now, at(q, "https://example.com/q", true)?.wait]).toEqual([0, 8_000]);
  });

  it("applies every budget a URL matches, and tells a slot past the hold limit without taking it", () => {
    const g = gate({
      budgets: [
        { match: "api.example.com/v1/*", limit: 5, window: "1m" },
        { match: "*.example.com", limit: 1, window: "1h" },
      ],
    });
    expect(at(g, "https://api.example.com/v1/items")).toMatchObject({ wait: 0, taken: true });
    const why = "budget *.example.com allows 1 per 1h";
    expect(at(g, "https://api.example.com/v1/items")).toEqual({ wait: 3_600_000, taken: false, why });
    now += 3_600_000;
    expect(at(g, "https://api.example.com/v1/items")).toMatchObject({ wait: 0, taken: true });
  });

  it("charges a request sent elsewhere only the budgets its first URL did not, and no gap again", () => {
    const g = gate({
      budgets: [
        { match: "example.com/a", limit: 1, window: "10s" },
        { match: "example.com/*", limit: 2, window: "10s" },
      ],
      default: { interval: "4s" },
    });
    expect(at(g, "https://example.com/a", true)).toMatchObject({ wait: 0 });
    // example.com/* was paid by /a; /b has no other budget, and its site's gap was paid too.
    expect(g.reserve("https://example.com/b", true, undefined, ["https://example.com/a"])).toBeUndefined();
    const b = gate({ budgets: [{ match: "example.com/b", limit: 1, window: "10s" }] });
    for (const wait of [0, 10_000])
      expect(b.reserve("https://example.com/b", false, undefined, ["https://example.com/a"])?.at).toBe(now + wait);
    // Sent on again (a second rule): what any URL before it paid for is not paid again.
    const p = gate({ budgets: [{ match: "example.com/p/*", limit: 1, window: "10s" }] });
    expect(at(p, "https://example.com/p/1")).toMatchObject({ wait: 0 });
    const before = ["https://example.com/p/1", "https://example.com/r/2"];
    expect(p.reserve("https://example.com/p/3", false, undefined, before)).toBeUndefined();
  });

  it("keeps the default's gap between the agent's requests to one site, give or take its jitter", () => {
    const g = gate({ default: { interval: "4s", jitter: 50 } }, () => 1);
    expect(at(g, "https://a.example.com/", true)).toMatchObject({ wait: 0, taken: true });
    // A page's own request is not the agent's: no gap.
    expect(at(g, "https://b.example.com/", false)).toBeUndefined();
    // random() = 1: the gap is 4s + 50%, and the release 50% of 4s later still.
    const why = "at least 4s between the agent's requests to example.com";
    expect(at(g, "https://b.example.com/x", true)).toEqual({ wait: 8_000, taken: true, why });
    // A page's own request after it waits in order behind it when a budget matches both.
    now += 5000;
    const both = gate({ budgets: [{ match: "example.com", limit: 3, window: "10s" }], default: { interval: "4s" } });
    at(both, "https://example.com/", true);
    expect(at(both, "https://example.com/", true)).toMatchObject({ wait: 4_000 });
    expect(at(both, "https://example.com/")).toMatchObject({ wait: 4_000 });
  });

  it("keeps the window across a restart in pace.json, and refuses a file it cannot read", () => {
    const pace = { budgets: [{ match: "example.com", limit: 1, window: "1m" }], default: { interval: "4s" } };
    at(gate(pace), "https://example.com/", true);
    now += 30_000;
    const g = gate(pace);
    expect(at(g, "https://example.com/", true)).toMatchObject({ wait: 30_000 });
    // A clock that goes back an hour keeps what was counted, at most the longest hold ahead: the budget
    // stays full for a window after that, not an hour, before and after restarts.
    const ahead = { wait: 120_000, taken: false };
    now -= 3_600_000;
    expect(at(g, "https://example.com/", true)).toMatchObject(ahead);
    now -= 3_600_000;
    expect(at(gate(pace), "https://example.com/")).toMatchObject(ahead);
    now += 100_000;
    expect(at(gate(pace), "https://example.com/")).toMatchObject({ wait: 20_000, taken: true });
    for (const text of ["{ not json", "{}", "[]", '{"budgets":{"example.com":["2000000"]}}']) {
      sb.write("state/pace.json", text);
      expect(() => gate(pace)).toThrow(/pace\.json cannot be read .*remove it to start the pace over/);
    }
  });

  it("counts a session's own holds once, and none past its slot and grace", () => {
    const g = gate({});
    const t0 = now;
    const mine = { session: "s", agent: true, until: t0 + 10_000 };
    const a = g.hold(mine);
    now += 1_000;
    const b = g.hold(mine);
    g.hold({ session: "other", agent: true, until: t0 + 5_000 });
    g.hold({ session: "s", agent: false, until: t0 + 60_000 });
    now += 1_000;
    a();
    now += 1_000;
    [b, b].forEach((release) => release());
    expect([g.holding("s"), g.holding(), g.heldMs("s", t0)]).toEqual([false, true, 3_000]);
    // Never released: it counts until its slot and a second of grace, then nothing holds.
    g.hold({ session: "s", agent: true, until: now + 2_000 });
    now += 10_000;
    expect([g.heldMs("s", t0), g.heldMs("other", t0), g.holding()]).toEqual([6_000, 5_000, false]);
  });

  it("keeps a held slot when the clock goes back a little, and bounds every slot by the longest hold", () => {
    const g = gate({ default: { interval: "50s" } });
    at(g, "https://example.com/", true);
    expect(at(g, "https://example.com/", true)).toMatchObject({ wait: 50_000, taken: true });
    now -= 11_000;
    // Its slot is now 61 s ahead: it counts at 60 s, so the next waits a gap after it.
    expect(at(g, "https://example.com/", true)).toMatchObject({ wait: 110_000, taken: false });
    const minute = gate({ budgets: [{ match: "a.example.com", limit: 1, window: "1m" }] });
    for (const wait of [0, 60_000]) expect(at(minute, "https://a.example.com/")).toMatchObject({ wait, taken: true });
    expect(at(minute, "https://a.example.com/")).toMatchObject({ wait: 120_000, taken: false });
    const long = gate({ budgets: [{ match: "b.example.com", limit: 1, window: "90s" }] });
    long.reserve("https://b.example.com/", false);
    expect(long.reserve("https://b.example.com/", false, 120_000)!.taken).toBe(false);
    const jitter = gate({ default: { interval: "4s", jitter: 50 } }, () => 1);
    at(jitter, "https://example.com/", true);
    now += 4_001;
    expect(at(jitter, "https://example.com/", true)!.wait).toBeGreaterThan(0);
  });
});

it("returns only the page reservation when its time equals the agent's", () => {
  const g = gate({ budgets: [{ match: "example.com", limit: 2, window: "3s" }], default: { interval: "4s" } });
  const url = "https://example.com/";
  const page = g.reserve(url, false)!;
  const agent = g.reserve(url, true)!;
  expect(page.at).toBe(agent.at);
  g.unreserve(url, page);
  expect(g.reserve(url, true)!.at - now).toBe(4000);
});

it("checks the released site gap and each budget again for queued tickets", () => {
  const g = gate({
    budgets: [
      { match: "example.com/*", limit: 2, window: "10s" },
      { match: "example.com/a", limit: 1, window: "3s" },
    ],
    default: { interval: "4s" },
  });
  const url = "https://example.com/a";
  const first = g.reserve(url, true)!;
  const second = g.reserve(url, true)!;
  const third = g.reserve(url, false)!;
  now += 524;
  g.release(first);
  expect(g.required(second)).toBe(now + 4000);
  now += 4000;
  g.release(second);
  expect(g.required(third)).toBe(now + 6000);
});

it("reloads releases made after the next server started", () => {
  const settings = { budgets: [{ match: "site.test", limit: 1, window: "3s" }] };
  const first = gate(settings);
  const next = gate(settings);
  at(first, "https://site.test");
  next.reload();
  expect(at(next, "https://site.test")?.wait).toBe(3000);
});

it("keeps the larger count of each time on reload", () => {
  const settings = { budgets: [{ match: "site.test", limit: 3, window: "3s" }] };
  const first = gate(settings);
  const next = gate(settings);
  at(first, "https://site.test");
  at(first, "https://site.test");
  at(next, "https://site.test");
  first.reload();
  expect(at(first, "https://site.test")?.wait).toBe(0);
  expect(at(first, "https://site.test")?.wait).toBe(3000);
});

it("keeps the default gap alone across restarts and drops old sites", () => {
  const settings = { default: { interval: "4s" } };
  sb.write("state/pace.json", '{"budgets":{}}');
  at(gate(settings), "https://site.test", true);
  now += 1000;
  const next = gate(settings);
  expect(at(next, "https://site.test", true)?.wait).toBe(3000);
  now += 4000;
  at(next, "https://other.test", true);
  expect(JSON.parse(readFileSync(file, "utf8")).agent).toEqual({ "other.test": now });
});

it("counts a held rewrite's hand-off once when the gate reloads during the hold", () => {
  const g = gate({ budgets: [{ match: "site.test", limit: 3, window: "1m" }] });
  const log = (g as unknown as { log: Map<string, number[]> }).log;
  const handOff = g.reserve("https://site.test/c", false)!;
  g.release(handOff);
  g.requeue(handOff, now + 5000);
  g.release(g.reserve("https://other.test", false) ?? g.reserve("https://site.test/z", false, 60_000)!);
  g.reload();
  g.restore(handOff);
  expect(log.get("site.test")).toEqual([now, now]);
});

it("refuses to hold a rewritten request whose first one was never counted", () => {
  const g = gate({ budgets: [{ match: "site.test", limit: 3, window: "1m" }] });
  expect(() => g.requeue(g.reserve("https://site.test/c", false)!, now)).toThrow(/before its first one was counted/);
});

it("loads unordered times and waits for the oldest request to expire", () => {
  const pace = { budgets: [{ match: "example.com", limit: 2, window: "3s" }] };
  sb.write("state/pace.json", JSON.stringify({ budgets: { "example.com": [now, now - 1000] } }));
  expect(at(gate(pace), "https://example.com/")).toMatchObject({ wait: 2000, taken: true });
  sb.write("state/pace.json", '{"budgets":{"example.com":[1,"2"]}}');
  expect(() => gate(pace)).toThrow(
    file + " cannot be read (it is not { budgets: { <match>: [<times>] } }); remove it to start the pace over",
  );
});
