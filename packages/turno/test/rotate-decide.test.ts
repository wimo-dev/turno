import { describe, expect, it } from "vitest";
import type { RotateConfig } from "../src/core/config.js";
import {
  ASSIGN_POINTS,
  type DecideInput,
  type History,
  type Sample,
  type Usage,
  burnRate,
  decide,
} from "../src/core/rotate/decide.js";

const NOW = 1_800_000_000;
const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

const config = (over: Partial<RotateConfig> = {}): RotateConfig => ({
  enabled: true,
  threshold: 95,
  exclude: [],
  pool: [],
  launcher: "turno",
  terminal: "auto",
  pausePrompt: "pause",
  resumePrompt: "resume",
  readyTimeoutMs: 10 * MIN * 1000,
  ...over,
});

/** A logged-in profile with a fresh snapshot and nothing used; `over` changes what a test is about. */
const usage = (profile: string, over: Partial<Usage> = {}): Usage => ({
  profile,
  fiveHour: { used: 0, resetsAt: NOW + 4 * HOUR },
  week: { used: 0, resetsAt: NOW + 5 * DAY },
  updatedAt: NOW - MIN,
  loggedIn: true,
  exhaustedUntil: null,
  ...over,
});

/** A profile whose five-hour window is `used` percent, resetting in `resetIn` seconds. */
const fiveHour = (used: number, resetIn = 4 * HOUR) => ({ used, resetsAt: NOW + resetIn });

const sample = (profile: string, ago: number, five: number | null, week: number | null = null): Sample => ({
  profile,
  at: NOW - ago,
  fiveHour: five,
  week,
});

const session = (sessionId: string, profile = "work") => ({ sessionId, profile });

/** Burn of 1 percent point per 10 minutes on the five-hour window of `work`. */
const burning = (used: number, per10min = 1): Sample[] => [
  sample("work", 10 * MIN, used - per10min),
  sample("work", 0, used),
];

function run(over: Partial<DecideInput> = {}) {
  return decide({
    now: NOW,
    config: config(),
    sessions: [session("s1")],
    usage: [usage("work", { fiveHour: fiveHour(96, 3 * HOUR) }), usage("personal"), usage("side")],
    samples: [],
    history: {},
    claimed: new Set(),
    handedOut: {},
    ...over,
  });
}

describe("decide", () => {
  it("triggers at the threshold when the reset is past exhaustion", () => {
    const out = run({
      usage: [
        usage("work", { fiveHour: fiveHour(96, 3 * HOUR) }),
        usage("personal", { fiveHour: fiveHour(20) }),
        usage("side", { fiveHour: fiveHour(50) }),
      ],
      samples: burning(96),
    });
    expect(out).toEqual([
      {
        kind: "rotate",
        sessionId: "s1",
        source: "work",
        target: "personal",
        percent: 96,
        window: "fiveHour",
        resetIn: 3 * HOUR,
      },
    ]);
  });

  it("waits when the reset comes before exhaustion", () => {
    const out = run({
      usage: [usage("work", { fiveHour: fiveHour(96, 10 * MIN) }), usage("personal")],
      samples: burning(96, 0.1),
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "skip", sessionId: "s1" });
    expect((out[0] as { reason: string }).reason).toMatch(/resets in 10m/);
  });

  it("without a burn rate, triggers only when the reset is more than 20 min away", () => {
    const at = (resetIn: number) =>
      run({ usage: [usage("work", { fiveHour: fiveHour(96, resetIn) }), usage("personal")] })[0]?.kind;
    expect(at(19 * MIN)).toBe("skip");
    expect(at(21 * MIN)).toBe("rotate");
  });

  it("weekly window triggers too", () => {
    const out = run({
      usage: [
        usage("work", { fiveHour: fiveHour(10), week: { used: 95, resetsAt: NOW + 3 * DAY } }),
        usage("personal"),
      ],
    });
    expect(out[0]).toMatchObject({ kind: "rotate", window: "week", percent: 95, resetIn: 3 * DAY });
  });

  it("below the threshold does nothing", () => {
    const out = run({ usage: [usage("work", { fiveHour: fiveHour(94) }), usage("personal")] });
    expect(out[0]).toMatchObject({ kind: "skip" });
    expect((out[0] as { reason: string }).reason).toMatch(/threshold/);
  });

  it("stale snapshot does not trigger", () => {
    const out = run({
      usage: [usage("work", { fiveHour: fiveHour(99), updatedAt: NOW - 11 * MIN }), usage("personal")],
    });
    expect(out).toEqual([{ kind: "skip", sessionId: "s1", reason: "usage unknown" }]);
  });

  it("a passed reset counts as 0", () => {
    // The source's window already reset, so its 99% is gone.
    const spent = run({ usage: [usage("work", { fiveHour: { used: 99, resetsAt: NOW - 1 } }), usage("personal")] });
    expect(spent[0]?.kind).toBe("skip");
    // A target at 99% with a passed reset is wide open.
    const open = run({
      usage: [
        usage("work", { fiveHour: fiveHour(96, 3 * HOUR) }),
        usage("personal", { fiveHour: { used: 99, resetsAt: NOW - 1 } }),
      ],
    });
    expect(open[0]).toMatchObject({ kind: "rotate", target: "personal" });
  });

  it("excluded profile is neither target nor source", () => {
    const work = usage("work", { fiveHour: fiveHour(96, 3 * HOUR) });
    const personal = usage("personal", { fiveHour: fiveHour(60) });
    // side has the most headroom of all (0% used) but is excluded, so s1 goes to personal.
    const asTarget = run({ config: config({ exclude: ["side"] }), usage: [work, personal, usage("side")] });
    expect(asTarget).toMatchObject([{ kind: "rotate", sessionId: "s1", target: "personal" }]);
    // A session on side is never moved out, even at 99% with the reset far away.
    const asSource = run({
      config: config({ exclude: ["side"] }),
      sessions: [session("s2", "side")],
      usage: [work, personal, usage("side", { fiveHour: fiveHour(99, 3 * HOUR) })],
    });
    expect(asSource).toMatchObject([{ kind: "skip", sessionId: "s2" }]);
    expect((asSource[0] as { reason: string }).reason).toMatch(/excluded/);
  });

  it("a pool limits both targets and sources", () => {
    const work = usage("work", { fiveHour: fiveHour(96, 3 * HOUR) });
    const personal = usage("personal", { fiveHour: fiveHour(60) });
    // side is outside the pool and has the most headroom, so s1 still goes to personal.
    const asTarget = run({ config: config({ pool: ["work", "personal"] }), usage: [work, personal, usage("side")] });
    expect(asTarget).toMatchObject([{ kind: "rotate", sessionId: "s1", target: "personal" }]);
    // A session on side is not moved either.
    const asSource = run({
      config: config({ pool: ["work", "personal"] }),
      sessions: [session("s2", "side")],
      usage: [work, personal, usage("side", { fiveHour: fiveHour(99, 3 * HOUR) })],
    });
    expect(asSource).toMatchObject([{ kind: "skip", sessionId: "s2" }]);
    expect((asSource[0] as { reason: string }).reason).toMatch(/pool/);
  });

  it("a session on a profile with no usage entry is unknown, not outside the pool", () => {
    const out = run({ sessions: [session("s1", "ghost")] });
    expect(out).toEqual([{ kind: "skip", sessionId: "s1", reason: "usage unknown" }]);
  });

  it("target limits", () => {
    const blocked = [
      usage("t1", { fiveHour: fiveHour(70) }),
      usage("t2", { week: { used: 90, resetsAt: NOW + 5 * DAY } }),
      usage("t3", { loggedIn: false }),
      usage("t4", { exhaustedUntil: NOW + HOUR }),
    ];
    const source = usage("work", { fiveHour: fiveHour(96, 3 * HOUR) });
    expect(run({ usage: [source, ...blocked] })).toEqual([
      { kind: "no-target", sessionId: "s1", source: "work", percent: 96 },
    ]);
    // Just inside the limits, and an exhausted mark that has expired, are fine.
    const open = run({
      usage: [source, ...blocked, usage("t5", { fiveHour: fiveHour(69.5) }), usage("t6", { exhaustedUntil: NOW - 1 })],
    });
    expect(open[0]).toMatchObject({ kind: "rotate", target: "t6" });
    const justInside = run({ usage: [source, ...blocked, usage("t5", { fiveHour: fiveHour(69.5) })] });
    expect(justInside[0]).toMatchObject({ kind: "rotate", target: "t5" });
  });

  it("spreads several sessions of one account across targets", () => {
    const targets = [usage("personal", { fiveHour: fiveHour(30) }), usage("side", { fiveHour: fiveHour(35) })];
    const trio = [session("s1"), session("s2"), session("s3")];
    const source = usage("work", { fiveHour: fiveHour(96, 3 * HOUR) });
    const targetsOf = (handedOut: Record<string, number>) =>
      run({ sessions: trio, usage: [source, ...targets], handedOut }).map((d) =>
        d.kind === "rotate" ? d.target : d.kind,
      );

    expect(targetsOf({})).toEqual(["personal", "side", "personal"]);
    // What rotate handed out in the last hour counts before the first assignment.
    expect(targetsOf({ personal: ASSIGN_POINTS })).toEqual(["side", "personal", "side"]);
  });

  it("does not change the handedOut it was given", () => {
    const handedOut = { personal: 10 };
    run({ handedOut });
    expect(handedOut).toEqual({ personal: 10 });
  });

  it("a tie goes to the profile rotated into longest ago, then to the name", () => {
    const tied = [usage("side"), usage("personal")];
    const source = usage("work", { fiveHour: fiveHour(96, 3 * HOUR) });
    const targetOf = (lastAssigned: Record<string, number>) => {
      const d = run({ usage: [source, ...tied], lastAssigned })[0];
      return d?.kind === "rotate" ? d.target : d?.kind;
    };
    expect(targetOf({ personal: NOW - HOUR, side: NOW - 5 * HOUR })).toBe("side");
    // A profile never rotated into counts as the oldest.
    expect(targetOf({ personal: NOW - HOUR })).toBe("side");
    expect(targetOf({})).toBe("personal");

    // After one assignment in this call, a tie goes to the other profile.
    const out = run({
      sessions: [session("s1"), session("s2")],
      usage: [source, usage("personal", { fiveHour: fiveHour(30) }), usage("side", { fiveHour: fiveHour(40) })],
      lastAssigned: { personal: NOW - 5 * HOUR, side: NOW - HOUR },
    });
    expect(out.map((d) => (d.kind === "rotate" ? d.target : d.kind))).toEqual(["personal", "side"]);
  });

  it("per-session caps", () => {
    const history: History = {
      recent: [NOW - 20 * MIN],
      thrice: [NOW - 2 * HOUR, NOW - 5 * HOUR, NOW - 9 * HOUR],
      twice: [NOW - 2 * HOUR, NOW - 5 * HOUR, NOW - 25 * HOUR],
      old: [NOW - 25 * HOUR, NOW - 26 * HOUR, NOW - 27 * HOUR],
    };
    const out = run({ sessions: [session("recent"), session("thrice"), session("twice"), session("old")], history });
    expect(out.map((d) => d.kind)).toEqual(["skip", "skip", "rotate", "rotate"]);
    expect((out[0] as { reason: string }).reason).toMatch(/20 min ago/);
    expect((out[1] as { reason: string }).reason).toMatch(/3 times/);
  });

  it("claimed session is skipped, and a failed one says how to free it", () => {
    const out = run({
      sessions: [session("s1"), session("s2"), session("s3")],
      claimed: new Set(["s1"]),
      failed: new Set(["s3"]),
    });
    expect(out[0]).toMatchObject({ kind: "skip", sessionId: "s1" });
    expect((out[0] as { reason: string }).reason).toMatch(/claim/);
    expect(out[1]?.kind).toBe("rotate");
    expect(out[2]).toMatchObject({ kind: "skip", reason: "a failed rotation waits for turno rotate clear" });
  });

  it("a window with an unknown reset waits instead of guessing", () => {
    const out = run({ usage: [usage("work", { fiveHour: { used: 99, resetsAt: null } }), usage("personal")] });
    expect(out[0]).toMatchObject({ kind: "skip" });
    expect((out[0] as { reason: string }).reason).toMatch(/reset/);
  });
});

describe("burnRate", () => {
  it("is percent per second over the last hour of the profile's samples", () => {
    const samples = [
      sample("work", 2 * HOUR, 10), // too old
      sample("work", 30 * MIN, 90),
      sample("personal", 30 * MIN, 0), // another profile
      sample("work", 15 * MIN, null), // no reading
      sample("work", 0, 93),
    ];
    expect(burnRate(samples, "work", "fiveHour", NOW)).toBeCloseTo(3 / (30 * MIN), 10);
    expect(burnRate([sample("work", 30 * MIN, 1, 20), sample("work", 0, 1, 26)], "work", "week", NOW)).toBeCloseTo(
      6 / (30 * MIN),
      10,
    );
  });

  it("needs two samples at least 5 minutes apart", () => {
    expect(burnRate([], "work", "fiveHour", NOW)).toBeUndefined();
    expect(burnRate([sample("work", 0, 90)], "work", "fiveHour", NOW)).toBeUndefined();
    expect(burnRate([sample("work", 4 * MIN, 90), sample("work", 0, 91)], "work", "fiveHour", NOW)).toBeUndefined();
    expect(burnRate([sample("work", 5 * MIN, 90), sample("work", 0, 91)], "work", "fiveHour", NOW)).toBeCloseTo(
      1 / (5 * MIN),
      10,
    );
  });

  it("reads only what follows a window reset inside the hour", () => {
    const samples = [sample("work", 40 * MIN, 99), sample("work", 20 * MIN, 1), sample("work", 0, 3)];
    expect(burnRate(samples, "work", "fiveHour", NOW)).toBeCloseTo(2 / (20 * MIN), 10);
    // A single reading after the reset is not enough.
    expect(burnRate([sample("work", 20 * MIN, 99), sample("work", 0, 1)], "work", "fiveHour", NOW)).toBeUndefined();
  });
});
