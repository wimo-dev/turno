"use client";

import { type RefObject, useEffect } from "react";
import { EASE, prefersReducedMotion } from "@/components/brand/ease";

/*
 * The landing's motion outside the hero, for the elements of the
 * landing that carry these attributes:
 *
 * data-reveal="hd"   a section heading: rises 34 px in 1 s; its <em> follows 0.22 s later.
 * data-reveal="rv"   a paragraph: rises 24 px in 0.9 s, 0.1 s late.
 * data-reveal="rvg"  a group: its children rise 40 px from 97 % in 0.95 s, 0.09 s apart.
 * data-scrub="wm"    the hero's wordmark: sinks up to 70 px as the hero's stage (the element
 *                    with data-hero-stage) scrolls away.
 * data-scrub="beat"  a statement: full and a little larger at the middle of the window, faint
 *                    and smaller away from it.
 * data-scrub="tilt"  a figure: leans back 16 degrees until it is three quarters of a window in.
 *
 * data-reveal="mc"   a measurement card: its drawing plays (by data-viz) when it scrolls in.
 * data-reveal="lay"  the layered drawing: its layers drop in, then a pulse travels down it and
 *                    the marks of each layer it reaches bounce, over and over.
 * data-reveal="toast" a notification slides in from the right.
 * data-reveal="batch" its children pop in, then the element with data-one beside it.
 * data-reveal="eng"  its children (the engines) rise and pop in.
 * data-reveal="term" its lines (data-tl) type in one by one.
 * data-reveal="ship" the element with data-pkg goes back and forth along data-lane.
 * data-reveal="stg"  its children (steps) slide in from the right.
 * data-reveal="tln"  its children (a timeline) grow from the left.
 *
 * A reveal hides only what starts below the window, and plays once when it scrolls in. A kind
 * marked `always` also plays when it was already in view (its show starts from hidden values
 * itself, or loops). With reduced motion nothing moves and everything stays visible. More kinds
 * go in REVEALS.
 */

type Values = Record<string, string>;

interface Reveal {
  hide: (el: HTMLElement) => void;
  /** Plays the reveal; `armed` says whether hide ran first. May return a stop for a loop. */
  show: (el: HTMLElement, armed: boolean) => (() => void) | undefined | void;
  always?: boolean;
}

function set(els: Iterable<Element>, values: Values) {
  for (const el of els) Object.assign((el as HTMLElement).style, values);
}

/** Takes the hidden values away and plays from them to the element's own values. */
function enter(els: Iterable<Element>, from: Values, duration: number, delay: number, each = 0) {
  let i = 0;
  for (const el of els) {
    const html = el as HTMLElement;
    for (const key of Object.keys(from)) html.style.removeProperty(key);
    html.animate([{ ...from, offset: 0 }], { duration, delay: delay + i * each, easing: EASE.expo, fill: "backwards" });
    i += 1;
  }
}

/* On a narrow screen a part comes in without the blur: a group there is several cards of nearly
   the height of the screen, all arriving within a second, and the blur is the costly part. Read
   once, when the script loads, so what hides a part and what brings it in always agree. */
const PLAIN = typeof window !== "undefined" && window.matchMedia("(max-width: 760px)").matches;
const outOfFocus = (values: Values, blur: string): Values => (PLAIN ? values : { ...values, filter: blur });

/* What a part comes in from: out of focus and a little low. The expo ease brings it in fast and
   lets it settle slowly. */
const HD_FROM = outOfFocus({ opacity: "0", translate: "0 34px" }, "blur(10px)");
const HD_EM_FROM = { opacity: "0", translate: "-18px 0" };
const RV_FROM = outOfFocus({ opacity: "0", translate: "0 24px" }, "blur(8px)");
const RVG_FROM = outOfFocus({ opacity: "0", translate: "0 40px", scale: "0.97" }, "blur(8px)");

/** power1.in (quadratic in). */
const POWER1_IN = "cubic-bezier(0.55, 0.085, 0.68, 0.53)";
const SINE_IN_OUT = "cubic-bezier(0.37, 0, 0.63, 1)";

const background = (el: Element | undefined | null) => (el ? getComputedStyle(el).backgroundColor : "rgba(0, 0, 0, 0)");

/** Plays from one set of values to the element's own, after delay. */
function from(el: Element, values: Keyframe, duration: number, delay: number, easing: string): Animation {
  return el.animate([{ ...values, offset: 0 }], { duration, delay, easing, fill: "backwards" });
}

function shuffled<T>(items: T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** The drawings of the four measurement cards (measured.tsx). */
const VIZ: Record<string, (card: HTMLElement) => void> = {
  // The blocks low-resource mode frees fade out one by one, from the last.
  memory: (card) => {
    const cells = Array.from(card.querySelectorAll<HTMLElement>("[data-drain] > i"));
    const used = background(cells[0]);
    const off = cells.filter((cell) => cell.dataset.k === "off");
    off.forEach((cell, i) => from(cell, { backgroundColor: used }, 450, 300 + (off.length - 1 - i) * 45, POWER1_IN));
  },
  // The lines a compact snapshot leaves out fade, in no order.
  tokens: (card) => {
    const kept = background(card.querySelector('[data-k="keep"]'));
    const dropped = shuffled(Array.from(card.querySelectorAll('[data-k="drop"]')));
    dropped.forEach((line, i) => from(line, { backgroundColor: kept }, 500, 300 + i * 30, POWER1_IN));
  },
  // Both bars grow at the same speed, so the shorter one ends first; then the gap shows.
  time: (card) => {
    const bars = Array.from(card.querySelectorAll<HTMLElement>("[data-bar]"));
    for (const bar of bars) {
      const share = Number.parseFloat(bar.style.width) / 100 || 1;
      from(bar, { width: "0%" }, 1700 * share, 250, "linear");
    }
    const gap = card.querySelector("[data-gap]");
    if (gap) from(gap, { opacity: "0" }, 500, 1750, EASE.power2);
  },
  // The steps pop in, then the wrong ones pulse three times.
  replay: (card) => {
    const dots = Array.from(card.querySelectorAll('[data-k="fine"], [data-k="bad"], [data-k="refused"], [data-k="skip"]'));
    dots.forEach((dot, i) => from(dot, { scale: "0", opacity: "0" }, 350, 200 + i * 12, EASE.back));
    for (const bad of card.querySelectorAll('[data-k="bad"]')) {
      bad.animate([{ scale: "1" }, { scale: "1.7" }], { duration: 320, delay: 1000, iterations: 6, direction: "alternate", easing: SINE_IN_OUT });
    }
  },
};

const POWER2_IN_OUT = "cubic-bezier(0.455, 0.03, 0.515, 0.955)";
const LAY_FROM = { opacity: "0", translate: "0 -26px", scale: "0.96" };

/**
 * The loop of the layered drawing (compare.tsx): the marks of the top layer bounce, the pulse
 * drops to the next layer, its marks bounce, and so on to the browsers; then it waits 0.9 s and
 * starts again. One infinite animation per element over the length of a round. Positions are
 * layout offsets inside the drawing, read once.
 */
function layers(lay: HTMLElement, delay: number): () => void {
  const slabs = Array.from(lay.querySelectorAll<HTMLElement>("[data-slab]"));
  const pulse = lay.querySelector<HTMLElement>("[data-pulse]");
  if (slabs.length < 4 || !pulse) return () => {};
  const base = pulse.offsetTop + 6;
  const top = (el: HTMLElement) => el.offsetTop - base;
  const bottom = (el: HTMLElement) => el.offsetTop + el.offsetHeight - base;

  const BLIP = 500;
  const UP = 160;
  const EACH = 50;
  const DROP = 500;
  const scales = [1.1, 1.05, 1.08, 1.12];
  const blips: { el: Element; at: number; scale: number }[] = [];
  const drops: { at: number; from: number; to: number }[] = [];
  let t = 0;
  slabs.slice(0, 4).forEach((slab, i) => {
    const marks = Array.from(slab.querySelectorAll("[data-blip]"));
    marks.forEach((el, j) => blips.push({ el, at: t + j * EACH, scale: scales[i] ?? 1.1 }));
    t += BLIP + Math.max(0, marks.length - 1) * EACH;
    const next = slabs[i + 1];
    if (i < 3 && next) {
      drops.push({ at: t, from: bottom(slab), to: top(next) });
      t += DROP;
    }
  });
  const round = t + 900;
  const at = (ms: number) => ms / round;
  const timing = { duration: round, delay, iterations: Number.POSITIVE_INFINITY };

  const animations = blips.map(({ el, at: start, scale }) =>
    el.animate(
      [
        { offset: 0, scale: "1", translate: "0 0" },
        { offset: at(start), scale: "1", translate: "0 0", easing: EASE.power2 },
        { offset: at(start + UP), scale: String(scale), translate: "0 -2px", easing: POWER2_IN_OUT },
        { offset: at(start + BLIP), scale: "1", translate: "0 0" },
        { offset: 1, scale: "1", translate: "0 0" },
      ],
      timing,
    ),
  );
  const path: Keyframe[] = [];
  const first = drops[0];
  if (first) path.push({ offset: 0, translate: `0 ${first.from}px` });
  for (const drop of drops) {
    path.push({ offset: at(drop.at), translate: `0 ${drop.from}px`, easing: POWER1_IN });
    path.push({ offset: at(drop.at + DROP), translate: `0 ${drop.to}px` });
  }
  const last = drops[drops.length - 1];
  if (last) path.push({ offset: 1, translate: `0 ${last.to}px` });
  animations.push(pulse.animate(path, timing));
  return () => {
    for (const animation of animations) animation.cancel();
  };
}

/** power1.inOut, one step softer than power2.inOut (sine in-out). */
const POWER1_IN_OUT = "cubic-bezier(0.445, 0.05, 0.55, 0.95)";
const BACK_STRONG = "cubic-bezier(0.34, 1.8, 0.64, 1)";

/** Plays each element from the same values, `each` ms apart. */
function each(els: Iterable<Element>, values: Keyframe, duration: number, delay: number, step: number, easing: string) {
  let i = 0;
  for (const el of els) {
    from(el, values, duration, delay + i * step, easing);
    i += 1;
  }
}

/** The session file of the box goes from one machine to the other and back, waiting 0.8 s at each end. */
function ship(el: HTMLElement): () => void {
  const lane = el.querySelector<HTMLElement>("[data-lane]");
  const pkg = el.querySelector<HTMLElement>("[data-pkg]");
  if (!lane || !pkg) return () => {};
  const d = Math.max(0, (lane.offsetWidth - pkg.offsetWidth) / 2 - 4);
  const go = 2600;
  const wait = 800;
  const round = 2 * (go + wait);
  const animation = pkg.animate(
    [
      { offset: 0, translate: `${-d}px 0`, easing: POWER1_IN_OUT },
      { offset: go / round, translate: `${d}px 0` },
      { offset: (go + wait) / round, translate: `${d}px 0`, easing: POWER1_IN_OUT },
      { offset: (2 * go + wait) / round, translate: `${-d}px 0` },
      { offset: 1, translate: `${-d}px 0` },
    ],
    { duration: round, iterations: Number.POSITIVE_INFINITY },
  );
  return () => animation.cancel();
}

const REVEALS: Record<string, Reveal> = {
  hd: {
    hide: (el) => {
      set([el], HD_FROM);
      set(el.querySelectorAll("em"), HD_EM_FROM);
    },
    show: (el) => {
      enter([el], HD_FROM, 1000, 0);
      enter(el.querySelectorAll("em"), HD_EM_FROM, 1000, 220);
    },
  },
  rv: {
    hide: (el) => set([el], RV_FROM),
    show: (el) => enter([el], RV_FROM, 900, 100),
  },
  rvg: {
    hide: (el) => set(el.children, RVG_FROM),
    show: (el) => enter(el.children, RVG_FROM, 950, 0, 90),
  },
  lay: {
    always: true,
    hide: (el) => set(el.querySelectorAll("[data-slab], [data-hop]"), LAY_FROM),
    show: (el, armed) => {
      if (armed) {
        Array.from(el.querySelectorAll("[data-slab], [data-hop]")).forEach((part, i) => {
          for (const key of Object.keys(LAY_FROM)) (part as HTMLElement).style.removeProperty(key);
          from(part, LAY_FROM, 800, i * 110, EASE.back);
        });
      }
      return layers(el, armed ? 2000 : 900);
    },
  },
  mc: {
    always: true,
    hide: () => {},
    show: (el) => VIZ[el.dataset.viz ?? ""]?.(el),
  },
  toast: {
    always: true,
    hide: () => {},
    show: (el) => {
      from(el, { opacity: "0", translate: "30px 0" }, 700, 600, EASE.back);
    },
  },
  batch: {
    always: true,
    hide: () => {},
    show: (el) => {
      each(el.children, { opacity: "0", scale: "0" }, 400, 300, 35, BACK_STRONG);
      each(el.parentElement?.querySelectorAll("[data-one]") ?? [], { opacity: "0", scale: "0.6" }, 600, 1150, 0, BACK_STRONG);
    },
  },
  eng: {
    always: true,
    hide: () => {},
    show: (el) => each(el.children, { opacity: "0", translate: "0 18px", scale: "0.8" }, 600, 250, 70, EASE.back),
  },
  term: {
    always: true,
    hide: () => {},
    show: (el) => each(el.querySelectorAll("[data-tl]"), { opacity: "0", translate: "-10px 0" }, 500, 300, 320, EASE.power2),
  },
  ship: {
    always: true,
    hide: () => {},
    show: (el) => ship(el),
  },
  stg: {
    always: true,
    hide: () => {},
    show: (el) => each(el.children, { opacity: "0", translate: "16px 0" }, 500, 350, 90, EASE.power2),
  },
  tln: {
    always: true,
    hide: () => {},
    show: (el) => {
      for (const child of el.children) (child as HTMLElement).style.transformOrigin = "0 50%";
      each(el.children, { scale: "0 1" }, 500, 400, 140, EASE.power2);
    },
  },
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** Runs the reveals and the scroll effects of the landing inside root. */
export function useLandingMotion(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = root.current;
    if (!el || prefersReducedMotion()) return;

    const armed = new WeakSet<Element>();
    const stops: Array<() => void> = [];
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const kind = REVEALS[target.dataset.reveal ?? ""];
          if (!kind) continue;
          if (entry.isIntersecting) {
            io.unobserve(target);
            if (armed.has(target) || kind.always) {
              const stop = kind.show(target, armed.has(target));
              if (stop) stops.push(stop);
            }
          } else if (!armed.has(target) && entry.boundingClientRect.top >= window.innerHeight - 1) {
            armed.add(target);
            kind.hide(target);
          }
        }
      },
      { threshold: 0, rootMargin: "0px 0px -10% 0px" },
    );
    for (const target of el.querySelectorAll("[data-reveal]")) io.observe(target);

    const wm = el.querySelector<HTMLElement>('[data-scrub="wm"]');
    const stage = el.querySelector<HTMLElement>("[data-hero-stage]") ?? wm;
    const beats = Array.from(el.querySelectorAll<HTMLElement>('[data-scrub="beat"]'));
    const tilts = Array.from(el.querySelectorAll<HTMLElement>('[data-scrub="tilt"]'));
    let frame = 0;
    const scrub = () => {
      frame = 0;
      const vh = window.innerHeight;
      if (wm && stage) {
        const t = clamp(-stage.getBoundingClientRect().top / vh + 0.3, 0, 1);
        wm.style.translate = `0 ${(t * 70).toFixed(1)}px`;
      }
      for (const beat of beats) {
        const r = beat.getBoundingClientRect();
        const d = Math.abs(r.top + r.height / 2 - vh / 2) / (vh * 0.5);
        beat.style.opacity = clamp(1.25 - d * 0.85, 0.2, 1).toFixed(3);
        beat.style.scale = clamp(1.04 - d * 0.09, 0.93, 1).toFixed(4);
      }
      for (const tilt of tilts) {
        const p = clamp((vh - tilt.getBoundingClientRect().top) / (vh * 0.75), 0, 1);
        tilt.style.transformOrigin = "50% 100%";
        tilt.style.transform = `perspective(1500px) rotateX(${((1 - p) * 16).toFixed(2)}deg) scale(${(0.9 + 0.1 * p).toFixed(4)})`;
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(scrub);
    };
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();

    return () => {
      io.disconnect();
      for (const stop of stops) stop();
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      for (const target of [wm, ...beats, ...tilts]) {
        target?.style.removeProperty("translate");
        target?.style.removeProperty("opacity");
        target?.style.removeProperty("scale");
        target?.style.removeProperty("transform");
      }
    };
  }, [root]);
}
