// Pointer cadence from the events the probe page records (lib/probe.mjs): how often pointer
// moves reach the page, how far apart, and how many samples each one carries
// (`getCoalescedEvents()`). Pure functions, so the unit tests feed them synthetic events.

import { median } from "./stats.mjs";

/** The `q` quantile (0 to 1) of a list of numbers, by nearest rank; NaN for an empty list. */
export function quantile(values, q) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return Number.NaN;
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil(q * v.length) - 1))];
}

/**
 * Trusted events of `type` in bursts: a gap longer than `gapMs` between two of them starts a new
 * burst. A burst is one movement (a hover, the path to a click, one step of a sweep).
 */
function bursts(events, type, gapMs = 100) {
  const out = [];
  let last;
  for (const e of events) {
    if (e.type !== type || e.trusted === false) continue;
    if (last === undefined || e.t - last > gapMs) out.push([]);
    out.at(-1).push(e);
    last = e.t;
  }
  return out;
}

/**
 * The spacing of events inside bursts, in ms, and how many gaps: the median (the mean of the two
 * middle gaps for an even count) and the nearest-rank p10 and p90.
 */
function spacing(groups) {
  const gaps = groups.flatMap((g) => g.slice(1).map((e, i) => Math.round((e.t - g[i].t) * 10) / 10));
  return { n: gaps.length, p10: quantile(gaps, 0.1), median: median(gaps), p90: quantile(gaps, 0.9) };
}

/**
 * The cadence of pointer moves in a list of probe events:
 * - `moves`, `rawUpdates`, `mouseMoves`: trusted pointermove, pointerrawupdate and mousemove events;
 * - `bursts`: movements, split at gaps over `gapMs`;
 * - `interval` and `rawInterval`: the spacing of pointermove and pointerrawupdate inside bursts;
 * - `perSecond`: pointer moves per second inside a burst (from the median spacing);
 * - `coalesced`: pointermove events by how many samples `getCoalescedEvents()` gave (none, one,
 *   two or more) and the mean.
 */
export function cadenceOf(events, { gapMs = 100 } = {}) {
  const moves = bursts(events, "pointermove", gapMs);
  const raws = bursts(events, "pointerrawupdate", gapMs);
  const flat = moves.flat();
  const counts = flat.map((e) => e.coalesced).filter(Number.isFinite);
  const interval = spacing(moves);
  return {
    moves: flat.length,
    rawUpdates: raws.flat().length,
    mouseMoves: events.filter((e) => e.type === "mousemove" && e.trusted !== false).length,
    bursts: moves.length,
    interval,
    rawInterval: spacing(raws),
    perSecond: interval.median > 0 ? Math.round(1000 / interval.median) : Number.NaN,
    coalesced: {
      none: counts.filter((c) => c === 0).length,
      one: counts.filter((c) => c === 1).length,
      many: counts.filter((c) => c >= 2).length,
      mean: counts.length ? Math.round((counts.reduce((a, b) => a + b, 0) / counts.length) * 100) / 100 : Number.NaN,
    },
  };
}

/** A sweep's marker: a trusted pointer or mouse move at the page's top-left corner (x under 10). */
const isMarker = (e) =>
  (e.type === "pointermove" || e.type === "pointerrawupdate" || e.type === "mousemove") &&
  e.trusted !== false &&
  e.x < 10;

/**
 * The events of each step of a sweep of `count` steps, split at its markers: before step n the
 * sweep moves to y 2 + n at the page's left edge, and after the last step to y 2 + count. Step n
 * is every event after marker n and before marker n + 1, the markers left out; a step whose
 * markers did not both reach the page is undefined. `closed` says the last marker arrived.
 */
export function sweepSteps(events, count) {
  const at = new Map();
  for (const [i, e] of events.entries())
    if (isMarker(e) && e.type === "pointermove") {
      const n = Math.round(e.y) - 2;
      if (n >= 0 && n <= count && !at.has(n)) at.set(n, i);
    }
  const steps = Array.from({ length: count }, (_, n) =>
    at.has(n) && at.has(n + 1) && at.get(n) < at.get(n + 1)
      ? events.slice(at.get(n) + 1, at.get(n + 1)).filter((e) => !isMarker(e))
      : undefined,
  );
  return { steps, closed: at.has(count) };
}
