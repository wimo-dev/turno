/**
 * The TypeScript twin of `native/turno-captcha-core/src/geometry.rs`: the anchor table, the two
 * gates, and the viewport to screen transform the OS path needs. Same names, same arithmetic
 * order, same `NaN` conventions (a `NaN` in an observation drops that axis from the fit), so the
 * oracle compares the two to the bit.
 */

import { type WidgetKind, KINDS } from "./detect.js";

/** A box in viewport CSS px: `x`, `y`, `width`, `height`. */
export type Rect = [x: number, y: number, width: number, height: number];

/** A point or a size. */
export type Pair = [x: number, y: number];

export interface AnchorPlan {
  kind: WidgetKind;
  dx: number;
  /** `NaN` for "centred in the box", which only Turnstile's checkbox uses. */
  dy: number;
  /** The fixed box to click, `[0, 0]` for a point. */
  size: Pair;
}

/**
 * The fallback offset from the anchor's top left for each widget, from SeleniumBase
 * (`sb_cdp.py`) and Captain (`page.ts`), in `KINDS` order.
 */
export const ANCHORS: readonly AnchorPlan[] = [
  { kind: "turnstile", dx: 18, dy: Number.NaN, size: [24, 24] },
  { kind: "recaptcha", dx: 26, dy: 35, size: [0, 0] },
  { kind: "hcaptcha", dx: 30, dy: 36, size: [0, 0] },
  { kind: "friendlycaptcha", dx: 27, dy: 34, size: [0, 0] },
  { kind: "geetest", dx: 0, dy: 0, size: [0, 0] },
  { kind: "datadome", dx: 0, dy: 0, size: [0, 0] },
  { kind: "perimeterx", dx: 0, dy: 0, size: [0, 0] },
];

/** The smallest Turnstile box a page can click: under it is the interaction-only widget. */
const TURNSTILE_MIN: Pair = [150, 40];

/** Whether a box of this kind may be clicked: the Turnstile gate, or "not empty" for the rest. */
export function sizeGate(kind: WidgetKind, rect: Rect): boolean {
  const [w, h] = [rect[2], rect[3]];
  if (kind === "turnstile") return w >= TURNSTILE_MIN[0] && h >= TURNSTILE_MIN[1];
  return w > 0 && h > 0;
}

/**
 * SeleniumBase's badge rule: a reCAPTCHA box in the bottom right corner (past 1040 by 640 of the
 * window, and within 110 px of both edges, measured to the box's far corner) is the badge shown
 * when no checkbox is configured.
 */
export function isBadge(rect: Rect, viewport: Pair): boolean {
  const [x, y] = [rect[0], rect[1]];
  const right = viewport[0] - (x + rect[2]);
  const bottom = viewport[1] - (y + rect[3]);
  return x > 1040 && y > 640 && right <= 110 && bottom <= 110;
}

/** The point to click inside an anchor box, or undefined when the box fails its gate. */
export function anchorPoint(kind: WidgetKind, rect: Rect): Pair | undefined {
  const plan = ANCHORS[KINDS.indexOf(kind)];
  if (!plan || !sizeGate(kind, rect)) return undefined;
  const dy = Number.isNaN(plan.dy) ? rect[3] / 2 - plan.size[1] / 2 : plan.dy;
  return [rect[0] + plan.dx, rect[1] + dy];
}

/** What the transform needs, read from the page and the window (`WindowFit` in the core). */
export interface WindowFit {
  /** The window's screen bounds, device independent px. */
  window: Rect;
  /** `innerWidth` and `innerHeight`, CSS px. */
  inner: Pair;
  /** The visual viewport's offset and scale, for pinch zoom. */
  visualOffset: Pair;
  visualScale: number;
  /** CSS px to screen device independent px. */
  zoom: number;
  devicePixelRatio: number;
  osScale: number;
  /** The chrome below the page, device independent px. */
  bottomChrome: number;
}

/** The screen's own points for a viewport CSS px point, before any fitted offset. */
export function toScreen(fit: WindowFit, point: Pair): Pair {
  const dx = (point[0] - fit.visualOffset[0]) * fit.visualScale * fit.zoom;
  const dy = (point[1] - fit.visualOffset[1]) * fit.visualScale * fit.zoom;
  const originX = fit.window[0] + (fit.window[2] - fit.inner[0] * fit.zoom) / 2;
  const originY = fit.window[1] + fit.window[3] - fit.inner[1] * fit.zoom - fit.bottomChrome;
  return [originX + dx, originY + dy];
}

/**
 * The mean of what the model missed, from observations `[clientX, clientY, screenX, screenY]`;
 * a `NaN` in a component leaves that axis out of its mean. Undefined without a whole row, or
 * when an axis has no finite value.
 */
export function fitTransform(observations: readonly number[], fit: WindowFit): Pair | undefined {
  if (observations.length === 0 || observations.length % 4 !== 0) return undefined;
  let [sumX, nX, sumY, nY] = [0, 0, 0, 0];
  for (let i = 0; i < observations.length; i += 4) {
    const predicted = toScreen(fit, [observations[i]!, observations[i + 1]!]);
    const ex = observations[i + 2]! - predicted[0];
    const ey = observations[i + 3]! - predicted[1];
    if (Number.isFinite(ex)) {
      sumX += ex;
      nX++;
    }
    if (Number.isFinite(ey)) {
      sumY += ey;
      nY++;
    }
  }
  if (nX === 0 || nY === 0) return undefined;
  return [sumX / nX, sumY / nY];
}
