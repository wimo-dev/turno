/**
 * The TypeScript twin of the captcha planners. Every function here has a Rust counterpart in
 * `native/turno-captcha-core/src/plan.rs` with the same name, the same arguments and, for the
 * same seed, the same plan. The captcha loop calls these through `native-core.ts`, which picks
 * the addon when it loaded and the twin otherwise; `test/native-plan.test.ts` runs both on the
 * same seeds and fails on any difference.
 *
 * What lives here is what only the captcha path needs: a drag along a track with an overshoot, a
 * press and hold, and a drag along a polyline; the move, the point and the timing stay in
 * `humanize.ts`, where the human-input path uses them. They follow the shape of the human drag
 * measured for slider captchas: a fast eased-out run, a small overshoot corrected in a few
 * steps, and a release exactly on the answer.
 */

import { type ActionLevel, type Box, type Persona, type Point, type Rng, pickPoint } from "../humanize.js";

/**
 * The random state after a draw, as the addon returns it with every plan: moving a key seed
 * and persona seed in and the next state out keeps a run that mixes the two on one sequence.
 */
export function nextSeed(rng: Rng): number {
  return (rng as unknown as { state: number }).state >>> 0;
}

/** One row of a packed plan: `x, y, waitMs, buttons`, where `buttons` is the CDP mask (0, 1, 2). */
export type PlanRow = [x: number, y: number, waitMs: number, buttons: number];

/** Drag along a straight track, the shape sliders of DataDome and GeeTest use. */
export interface DragOptions {
  /** How far past the answer the pointer runs before it comes back, in px; 0 for none. */
  overshoot?: number;
  /** Release right where the first run stops instead of correcting back (DataDome's drop). */
  releaseAtOvershoot?: boolean;
}

/** Press and hold inside a box for as long as a progress signal says (PerimeterX). */
export interface HoldOptions {
  /** Random micro-move radius inside the button, in px. */
  wander?: number;
  /** Mean time between micro-moves, in ms. */
  wanderMs?: number;
}

const HOLD_CAP_MS = 15_000;

/**
 * A drag from `from` to `to`, in the shape of a human correction: an eased-out run of 22 to 32
 * steps that goes `overshoot` px past the answer, then a settle of up to four short steps back
 * onto it, and the button released exactly at `to` after a short pause. With
 * `releaseAtOvershoot` (DataDome's slider, whose target centre is the drop point plus an offset)
 * the run releases where it stops.
 */
export function planDrag(
  from: Point,
  to: Point,
  opts: DragOptions,
  level: ActionLevel,
  rng: Rng,
  persona: Persona,
): PlanRow[] {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 1) return [];
  const overshoot = Math.max(0, opts.overshoot ?? 0);
  // Wall-clock ms only feed the waits, so they are rounded and held in a 32-bit integer: the
  // product of two floats can land a last bit apart in V8 and in Rust, and the release row (which
  // is always the answer) must match the addon exactly.
  const count = Math.round(rng.range(22, 32));
  const totalMs = ((level === "full" ? 780 : 520) * rng.range(0.9, 1.15)) / persona.speed;
  const ux = (to.x - from.x) / distance;
  const uy = (to.y - from.y) / distance;
  const nx = -uy;
  const ny = ux;
  const drift = rng.normal(0, 0.5);
  // The run stops at the release point: the answer, plus the overshoot on release-at-overshoot
  // (DataDome's drop lands past the target and lets go), else the answer itself and then a settle
  // back to it with the sideways drift corrected on the way.
  const release = opts.releaseAtOvershoot;
  const stopX = to.x + ux * overshoot + (release ? nx * drift : 0);
  const stopY = to.y + uy * overshoot + (release ? ny * drift : 0);
  const out: PlanRow[] = [];
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    // Ease-out cubic: most of the distance in the first third, like a hand flicking a slider.
    const e = 1 - (1 - t) ** 3;
    out.push([
      from.x + (stopX - from.x) * e,
      from.y + (stopY - from.y) * e,
      Math.round((totalMs / count) * rng.range(0.85, 1.15)),
      1,
    ]);
  }
  if (!release && overshoot > 0) {
    const settle = Math.max(1, Math.min(4, Math.round(overshoot / 2)));
    const hold = rng.range(40, 110);
    for (let i = 1; i <= settle; i++) {
      const t = i / settle;
      out.push([
        stopX + (to.x - stopX) * t,
        stopY + (to.y - stopY) * t,
        i === 1 ? Math.round(hold) : Math.round(rng.range(10, 30)),
        1,
      ]);
    }
  }
  // Released on the answer with the button up, except on release-at-overshoot: there the hand lets
  // go where the run stopped, past the target (DataDome's drop point), still holding the button.
  if (release) {
    out.push([stopX, stopY, Math.round(rng.range(20, 60)), 1]);
  } else {
    out.push([to.x, to.y, Math.round(overshoot === 0 ? rng.range(10, 30) : rng.range(20, 60)), 0]);
  }
  return out;
}

/**
 * A press and hold inside `box`: a small move onto a point drawn like `pickPoint`, the button
 * down, micro-moves inside the button at a human rate until `holdMs`, then the button up on the
 * last point. `holdMs` is capped so a solver can never hold a button indefinitely.
 */
export function planHold(box: Box, holdMs: number, rng: Rng, opts: HoldOptions = {}): PlanRow[] {
  const wander = opts.wander ?? 1.5;
  const wanderMs = opts.wanderMs ?? 45;
  const point = pickPoint(box, rng);
  // No approach row: the player has already moved the pointer onto this point (the hold lands on
  // it, unlike a drag, so the plan starts with the button down).
  const rows: PlanRow[] = [];
  const held = Math.max(0, Math.min(HOLD_CAP_MS, holdMs));
  let elapsed = 0;
  let x = point.x;
  let y = point.y;
  while (elapsed < held) {
    // At least a millisecond even when what is left is less: a zero wait would be a second row at
    // the same instant, and the addon would draw a different number of rows.
    // At least a millisecond even when what is left is less: a zero wait would be a second row at
    // the same instant, and the addon would draw a different number of rows.
    const want = wanderMs * rng.range(0.6, 1.4);
    const wait = Math.max(1, Math.round(Math.min(held - elapsed, want)));
    elapsed += wait;
    x = Math.min(box.x + box.width - 1, Math.max(box.x + 1, x + rng.normal(0, wander / 2)));
    y = Math.min(box.y + box.height - 1, Math.max(box.y + 1, y + rng.normal(0, wander / 2)));
    rows.push([x, y, Math.round(wait), 1]);
  }
  rows.push([x, y, Math.round(rng.range(20, 60)), 0]);
  return rows;
}

/**
 * A drag along a polyline (the ball path of GeeTest's canvas type): the points are walked with
 * the ease of `planDrag` per segment and a short pause on each vertex, button held throughout.
 */
export function planAlong(points: readonly Point[], level: ActionLevel, rng: Rng, persona: Persona): PlanRow[] {
  if (points.length < 2) return [];
  const out: PlanRow[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const segment = Math.hypot(b.x - a.x, b.y - a.y);
    if (segment < 0.5) continue;
    const count = Math.max(4, Math.round(segment / (level === "full" ? 6 : 10)));
    const totalMs = (segment / persona.speed) * rng.range(2.2, 3.2);
    for (let k = 1; k <= count; k++) {
      const t = k / count;
      const e = 1 - (1 - t) ** 3;
      out.push([
        a.x + (b.x - a.x) * e,
        a.y + (b.y - a.y) * e,
        Math.round((totalMs / count) * rng.range(0.85, 1.15)),
        1,
      ]);
    }
  }
  const last = points[points.length - 1]!;
  out.push([last.x, last.y, Math.round(rng.range(20, 60)), 0]);
  return out;
}

/** The input snaps what it draws, as the addon does, to a 256th of a CSS px (a `u16` subpixel). */
const SUBPIXEL = 256;

function quantize(rows: PlanRow[]): PlanRow[] {
  return rows.map(([x, y, wait, buttons]) => [
    Math.round(x * SUBPIXEL) / SUBPIXEL,
    Math.round(y * SUBPIXEL) / SUBPIXEL,
    wait,
    buttons,
  ]);
}

/** A drag, snapped as the addon snaps it: see `quantize`. */
export function snappedDrag(...args: Parameters<typeof planDrag>): PlanRow[] {
  return quantize(planDrag(...args));
}

/** A path along a polyline, snapped as the addon snaps it: see `quantize`. */
export function snappedAlong(...args: Parameters<typeof planAlong>): PlanRow[] {
  return quantize(planAlong(...args));
}
