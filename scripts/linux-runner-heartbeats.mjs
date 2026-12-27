/**
 * Heartbeats that ci.yml's choose step (scripts/linux-runner.test.mjs) and the sweep's
 * readHeartbeat (scripts/ci-retry.test.mjs) must read alike, at NOW (seconds). Each row is
 * [what, heartbeat, label, up]: `label` when the step sends this repository's push to the
 * self-hosted Linux runner, `up` when the sweep sees the box taking jobs. They differ only where the
 * step also needs a free slot.
 */
export const NOW = 1_800_000_000;
const ts = (age) => new Date((NOW - age) * 1000).toISOString().replace(".000", "");
/** A heartbeat of the exact shape the box writes, `age` seconds old. */
export const hb = (age, state = "ready", free = 6) => JSON.stringify({ ts: ts(age), state, free, slots: 6 });
const fraction = (age, digits) => hb(age).replace("Z", `${digits}Z`);
const at = (t) => JSON.stringify({ ts: t, state: "ready", free: 6 });
const year = Number(ts(5).slice(0, 4)) - 1;
/**
 * Days that do not exist, all before NOW (the year before NOW's is not a leap year): date -d refuses
 * them, and Date.parse rolls them over to a real day that the sweep must not read.
 */
export const IMPOSSIBLE_DAYS = [
  ts(5).replace(/^\d{4}-\d{2}-\d{2}/, `${year}-11-31`),
  ts(5).replace(/^\d{4}-\d{2}-\d{2}/, `${year}-02-29`),
  ts(2 * 86_400).replace(/T\d{2}:\d{2}:\d{2}/, "T24:00:00"),
];
/** States outside the box's five. */
export const UNKNOWN_STATES = [undefined, null, "", "idle", "Ready", "ready "];

export const HEARTBEATS = [
  ["ready, 20 s old", hb(20), true, true],
  ["busy with a free slot", hb(60, "busy", 2), true, true],
  ["busy with no free slot (the sweep waits for its queue)", hb(10, "busy", 0), false, true],
  ["no free", JSON.stringify({ ts: ts(0), state: "ready" }), false, true],
  ["a fractional free", hb(10, "ready", 1.5), false, true],
  ["180 s old", hb(180), true, true],
  ["181 s old", hb(181), false, false],
  ["179.5 s old", fraction(180, ".5"), true, true],
  ["180.5 s old", fraction(181, ".5"), false, false],
  ["30 s ahead", hb(-30), true, true],
  ["60 s ahead", hb(-60), true, true],
  ["60.0 s ahead", fraction(-60, ".0"), true, true],
  ["60.5 s ahead", fraction(-60, ".5"), false, false],
  ["61 s ahead", hb(-61), false, false],
  ...["draining", "stopping", "stuck"].map((state) => [`${state} with a free slot`, hb(10, state, 3), false, false]),
  // The step's regex refuses these before date runs, so GNU date and the uutils one agree; date
  // itself refuses month 13.
  ...[
    " ",
    "now",
    "today",
    "1 minute ago",
    ts(5).replace("T", " "),
    ts(5).replace("Z", "+00:00"),
    ` ${ts(5)}`,
    `${ts(5)} `,
    `${ts(5)} 1 hour ago`,
    ts(5).replace("Z", "z"),
    ts(5).replace("T", "t"),
    ts(5).replace(/-\d{2}-/, "-13-"),
    ...IMPOSSIBLE_DAYS,
  ].map((t) => [`ts ${JSON.stringify(t)}`, at(t), false, false]),
  // jq alone would take these: something before the {, two objects, a number that is not finite.
  ...["\uFEFF", " "].map((before) => [`${JSON.stringify(before)} first`, before + hb(5), false, false]),
  ["two objects", hb(5) + hb(5), false, false],
  ...["NaN", "nan", "Infinity", "-Infinity", "1e999"].map((n) => [
    `slots ${n}`,
    hb(5).replace('"slots":6', `"slots":${n}`),
    false,
    false,
  ]),
  ...["NaN", "1e999"].map((n) => [`a nested ${n}`, hb(5).replace("}", `,"x":{"y":${n}}}`), false, false]),
  ...UNKNOWN_STATES.map((state) => [
    `state ${JSON.stringify(state)}`,
    JSON.stringify({ ts: ts(5), state, free: 6 }),
    false,
    false,
  ]),
  ...["", "not json", "null", "{}", '{"state":"ready","free":3}'].map((h) => [JSON.stringify(h), h, false, false]),
];
