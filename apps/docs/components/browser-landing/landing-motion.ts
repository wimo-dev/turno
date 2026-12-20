"use client";

import { type RefObject, useEffect } from "react";
import { EASE, prefersReducedMotion } from "@/components/brand/ease";

/*
 * The landing's motion outside the hero, as the canvas logic runs it, for the elements of the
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
 * A reveal hides only what starts below the window, and plays once when it scrolls in. With
 * reduced motion nothing moves and everything stays visible. More kinds go in REVEALS.
 */

type Values = Record<string, string>;

interface Reveal {
  hide: (el: HTMLElement) => void;
  show: (el: HTMLElement) => void;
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

const HD_FROM = { opacity: "0", translate: "0 34px" };
const HD_EM_FROM = { opacity: "0", translate: "-18px 0" };
const RV_FROM = { opacity: "0", translate: "0 24px" };
const RVG_FROM = { opacity: "0", translate: "0 40px", scale: "0.97" };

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
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** Runs the reveals and the scroll effects of the landing inside root. */
export function useLandingMotion(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = root.current;
    if (!el || prefersReducedMotion()) return;

    const armed = new WeakSet<Element>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const kind = REVEALS[target.dataset.reveal ?? ""];
          if (!kind) continue;
          if (entry.isIntersecting) {
            io.unobserve(target);
            if (armed.has(target)) kind.show(target);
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
