import { EASE } from "@/components/brand/ease";
import { type MomentId, SATELLITE_TILT } from "./data";

/*
 * The hero's change of moment, as the canvas timeline runs it (logic.js, go()): the window flies
 * out to the small window of the moment it leaves, the orb comes up behind it, your request shows
 * in the pill, the content changes, and the window flies back in from the small window of the new
 * moment. Each element gets one Web Animation over the whole timeline, built from steps that start
 * at the same times as in the canvas. Only the individual transform properties (translate, scale,
 * rotate) move, so the tilt the small windows carry in CSS stays. The opening of the hero is CSS
 * (hero.module.css).
 */

const EASE_POWER3_IN = "cubic-bezier(0.55, 0.055, 0.675, 0.19)";

type Frame = Record<string, string | number>;

interface Step {
  at: number;
  dur: number;
  to: Frame;
  /** Values to jump to at `at`, before the step plays. */
  from?: Frame;
  ease?: string;
}

/** One animation for an element over `total` seconds, from `start` through the steps in order. */
function track(el: Element | null | undefined, total: number, start: Frame, steps: Step[]): Animation | undefined {
  if (!el) return undefined;
  let now: Frame = { ...start };
  const frames: Keyframe[] = [{ ...now, offset: 0 }];
  for (const step of steps) {
    const a = Math.min(1, step.at / total);
    const b = Math.min(1, (step.at + step.dur) / total);
    if (step.from) {
      frames.push({ ...now, offset: a });
      now = { ...now, ...step.from };
    }
    frames.push({ ...now, offset: a, easing: step.ease ?? "ease-out" });
    now = { ...now, ...step.to };
    frames.push({ ...now, offset: b });
  }
  frames.push({ ...now, offset: 1 });
  return el.animate(frames, { duration: total * 1000 });
}

interface Home {
  x: number;
  y: number;
  s: number;
  r: number;
  el: HTMLElement | null;
}

export interface HeroParts {
  stage: HTMLElement;
  win: HTMLElement;
  orb: HTMLElement | null;
  ask: HTMLElement | null;
  bubble: HTMLElement | null;
  cursor: HTMLElement | null;
  satellites: Map<MomentId, HTMLElement>;
}

/** Where the small window of a moment sits, from the center of the stage; below 1280 px, where
    the small windows are hidden, a point just under the window. */
function home(parts: HeroParts, id: MomentId): Home {
  const el = parts.satellites.get(id);
  if (!el || !el.offsetParent) return { x: 0, y: 46, s: 0.8, r: 0, el: null };
  const a = el.getBoundingClientRect();
  const b = parts.stage.getBoundingClientRect();
  // On a short screen the window is zoomed (hero.module.css): its translate counts in zoomed
  // pixels and its offsetWidth in its own, so both are brought back to the page's pixels.
  const z = Number.parseFloat(getComputedStyle(parts.win).zoom) || 1;
  return {
    x: (a.left + a.width / 2 - (b.left + b.width / 2)) / z,
    y: (a.top + a.height / 2 - (b.top + b.height / 2)) / z,
    s: el.offsetWidth / (parts.win.offsetWidth * z),
    r: SATELLITE_TILT[id],
    el,
  };
}

const TOTAL = 3.45;
const SWITCH_AT = 640;

const place = (h: Home, opacity: number): Frame => ({
  translate: `${h.x}px ${h.y}px`,
  scale: h.s,
  rotate: `${h.r}deg`,
  opacity,
});
const REST: Frame = { translate: "0px 0px", scale: 1, rotate: "0deg", opacity: 1 };

/**
 * Plays the change from one moment to another. `onSwitch` runs when the content should change
 * (0.64 s in), `onDone` when the window is back (3.45 s). The returned function ends the change
 * at once: the animations stop where the page rests, and the content switches if it had not.
 */
export function changeMoment(parts: HeroParts, from: MomentId, to: MomentId, onSwitch: () => void, onDone: () => void): () => void {
  const a = home(parts, from);
  const b = home(parts, to);
  const animations = [
    track(parts.bubble, TOTAL, { opacity: 1, translate: "0px 0px", scale: 1 }, [
      { at: 0, dur: 0.25, to: { opacity: 0, translate: "0px 10px" }, ease: EASE.power2In },
      { at: 2.9, dur: 0.55, from: { opacity: 0, translate: "0px 12px", scale: 0.92 }, to: { opacity: 1, translate: "0px 0px", scale: 1 }, ease: EASE.back },
    ]),
    track(parts.cursor, TOTAL, { opacity: 1 }, [
      { at: 0, dur: 0.2, to: { opacity: 0 } },
      { at: 2.8, dur: 0.3, to: { opacity: 1 } },
    ]),
    track(parts.win, TOTAL, REST, [
      { at: 0.05, dur: 0.55, to: place(a, 0), ease: EASE_POWER3_IN },
      { at: 2.2, dur: 1, from: place(b, 0), to: REST, ease: EASE.expo },
    ]),
    track(parts.orb, TOTAL, { opacity: 0, scale: 0.55 }, [
      { at: 0.22, dur: 0.7, to: { opacity: 1, scale: 1 }, ease: EASE.back },
      { at: 2.35, dur: 0.4, to: { opacity: 0, scale: 0.6 }, ease: EASE.power2In },
    ]),
    track(parts.ask, TOTAL, { opacity: 0, translate: "0px 20px", scale: 0.94 }, [
      { at: 0.72, dur: 0.55, to: { opacity: 1, translate: "0px 0px", scale: 1 }, ease: EASE.expo },
      { at: 2.05, dur: 0.3, to: { opacity: 0, translate: "0px -14px" }, ease: EASE.power2In },
    ]),
    track(a.el, TOTAL, { opacity: 0, scale: 0.86 }, [{ at: 0.42, dur: 0.4, to: { opacity: 1, scale: 1 }, ease: EASE.power2 }]),
    track(b.el, TOTAL, { opacity: 1, scale: 1 }, [{ at: 2.1, dur: 0.3, to: { opacity: 0, scale: 0.86 }, ease: EASE.power2In }]),
  ];
  let switched = false;
  const doSwitch = () => {
    if (switched) return;
    switched = true;
    onSwitch();
  };
  const switchTimer = window.setTimeout(doSwitch, SWITCH_AT);
  const doneTimer = window.setTimeout(onDone, TOTAL * 1000);
  return () => {
    window.clearTimeout(switchTimer);
    window.clearTimeout(doneTimer);
    for (const animation of animations) animation?.cancel();
    doSwitch();
  };
}
