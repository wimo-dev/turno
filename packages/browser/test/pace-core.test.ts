import { expect, it } from "vitest";
import { compile, decide, required, release, trimAgent, type PaceState } from "../src/pace-core.js";

const settings = {
  budgets: [
    { match: "example.com", limit: 2, window: "3s" },
    { match: "example.com/items/*", limit: 1, window: "2s" },
  ],
  default: { interval: "1s", jitter: 50 },
};
const item = "https://example.com/items/42?q=x";
const other = "https://other.test/";

it("keeps the same slots and times as the original gate", () => {
  const draws = [0.75, 0.2, 0.9, 0.4];
  let index = 0;
  const random = () => draws[index++ % draws.length]!;
  const plan = compile(settings);
  let state: PaceState = {
    log: new Map(plan.rules.map((r) => [r.match, []])),
    lastAgent: new Map(),
    pending: new Set(),
  };
  function step(now: number, url?: string, agent = false, except?: string[]) {
    const limit = agent ? 0 : 60_000;
    const result = url
      ? decide(state, { now, url, agent, plan, random, deadline: now + limit, maxWaitMs: limit, except })
      : undefined;
    const ticket = result ? result.ticket : [...state.pending][0]!;
    const at = result ? ticket?.at : required(state, () => now, ticket!);
    const kind = result?.decision ?? (at! > now ? "wait" : "admit");
    if (result) state = result.state;
    if (kind === "admit") {
      state = release(state, now, [ticket!]);
      state.lastAgent = trimAgent(state, now, plan);
    }
    return [
      kind,
      at ?? null,
      ticket?.why ?? null,
      ticket?.taken ?? null,
      ...Array.from(state.log.values(), (a) => a.slice()),
      Object.fromEntries(state.lastAgent),
      Array.from(state.pending, (p) => p.at),
    ];
  }
  // Recorded with the original gate. Each row has the decision, slot, reason, taken flag, both logs, agent times and queue.
  const trace = [
    step(0, other),
    step(0, item),
    step(10, item, false, [item]),
    step(100, item),
    step(200, item),
    step(300, other, true),
    step(400, other, true),
    step(1550, other, true),
    step(2900),
    step(4750), // The release at 2900 moves the slot from 4475 to 4900.
    step(4900),
    step(7900, item),
    step(7200, item),
    step(80000),
    step(10000, item), // Clamp the release at 80000 to 60000 ms ahead of the clock.
  ];

  expect(trace).toStrictEqual([
    ["skip", null, null, null, [], [], {}, []],
    ["admit", 0, "budget example.com allows 2 per 3s", true, [0], [0], {}, []],
    ["skip", null, null, null, [0], [0], {}, []],
    ["wait", 2375, "budget example.com/items/* allows 1 per 2s", true, [0], [0], {}, [2375]],
    ["wait", 4475, "budget example.com/items/* allows 1 per 2s", true, [0], [0], {}, [2375, 4475]],
    [
      "admit",
      300,
      "at least 1s between the agent's requests to other.test",
      true,
      [0],
      [0],
      { "other.test": 300 },
      [2375, 4475],
    ],
    [
      "stop",
      1575,
      "at least 1s between the agent's requests to other.test",
      false,
      [0],
      [0],
      { "other.test": 300 },
      [2375, 4475],
    ],
    [
      "admit",
      1550,
      "at least 1s between the agent's requests to other.test",
      true,
      [0],
      [0],
      { "other.test": 1550 },
      [2375, 4475],
    ],
    [
      "admit",
      2375,
      "budget example.com/items/* allows 1 per 2s",
      true,
      [0, 2900],
      [0, 2900],
      { "other.test": 1550 },
      [4475],
    ],
    [
      "wait",
      4900,
      "budget example.com/items/* allows 1 per 2s",
      true,
      [0, 2900],
      [0, 2900],
      { "other.test": 1550 },
      [4475],
    ],
    ["admit", 4900, "budget example.com/items/* allows 1 per 2s", true, [0, 2900, 4900], [0, 2900, 4900], {}, []],
    ["admit", 7900, "budget example.com allows 2 per 3s", true, [7900], [7900], {}, []],
    ["wait", 10350, "budget example.com/items/* allows 1 per 2s", true, [7900], [7900], {}, [10350]],
    ["admit", 10350, "budget example.com/items/* allows 1 per 2s", true, [7900, 80000], [7900, 80000], {}, []],
    ["stop", 72200, "budget example.com/items/* allows 1 per 2s", false, [7900, 70000], [70000], {}, []],
  ]);
});

it("counts a ticket once when released twice in one call", () => {
  const plan = compile(settings);
  const state: PaceState = {
    log: new Map(plan.rules.map((r) => [r.match, []])),
    lastAgent: new Map(),
    pending: new Set(),
  };
  const result = decide(state, { now: 0, url: item, agent: false, plan, random: () => 0, deadline: 60000 });
  const slot = result.ticket!;
  const released = release(result.state, 100, [slot, slot]);
  expect(slot.released).toBe(100);
  expect([...released.log.values()]).toStrictEqual([[100], [100]]);
});

it("keeps budget and agent times from moving back on release", () => {
  const plan = compile(settings);
  const state: PaceState = {
    log: new Map(plan.rules.map((r) => [r.match, []])),
    lastAgent: new Map(),
    pending: new Set(),
  };
  const input = { url: item, agent: true, plan, random: () => 0.5, deadline: 60_000 };
  const first = decide(state, { ...input, now: 10_000 });
  const sent = release(first.state, 10_000, [first.ticket!]);
  sent.lastAgent.set("example.com", 10_500);
  const next = decide(sent, { ...input, now: 10_500 });
  const result = release(next.state, 9_000, [next.ticket!]);
  expect(result.log.get("example.com")).toEqual([10_000, 10_000]);
  expect(result.lastAgent.get("example.com")).toBe(10_500);
  expect(next.ticket!.released).toBe(10_000);
});
