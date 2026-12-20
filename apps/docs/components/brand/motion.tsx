"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { EASE, easeOut, prefersReducedMotion } from "./ease";

/*
 * The motion helpers of app/brand.css that need a script: tb-stg, tb-bars with tb-grow, tb-cnt
 * and tb-prog (tb-in is CSS only). Mounted once in the root layout; it scans the page again after
 * each navigation. Only what starts below the window waits to be seen, and only on a page that
 * scrolls, so nothing above the fold blinks out after the first paint. With reduced motion it
 * leaves everything as it is, apart from the reading progress bar, which follows the scroll.
 */

const SEEN = "data-tb-seen";
const HELD = "data-tb-held";

function startsBelow(el: Element): boolean {
  const tall = document.documentElement.scrollHeight > window.innerHeight * 1.15;
  return tall && el.getBoundingClientRect().top >= window.innerHeight - 1;
}

function grow(bars: Element[], duration: number, delay: number, each: number): Animation[] {
  return bars.map((bar, i) =>
    bar.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration, delay: delay + i * each, easing: EASE.power3, fill: "backwards" }),
  );
}

function rise(items: Element[]): Animation[] {
  return items.map((item, i) =>
    item.animate([{ opacity: 0, transform: "translateY(26px)" }, { opacity: 1, transform: "translateY(0)" }], {
      duration: 650,
      delay: i * 60,
      easing: EASE.power3,
      fill: "backwards",
    }),
  );
}

/**
 * Counts an element from data-from (0 by default) to data-to, then puts back its own text (the
 * final value as written). When that text groups thousands with commas, so does the count.
 */
function countUp(el: HTMLElement, frames: Set<number>): () => void {
  const to = Number.parseFloat(el.dataset.to ?? "");
  const final = el.textContent;
  if (!Number.isFinite(to)) return () => {};
  const from = Number.parseFloat(el.dataset.from ?? "0") || 0;
  const dec = Number.parseInt(el.dataset.dec ?? "0", 10) || 0;
  const suffix = el.dataset.suf ?? "";
  const grouped = (final ?? "").includes(",");
  const format = (value: number) => (grouped ? Math.round(value).toLocaleString("en-US") : value.toFixed(dec)) + suffix;
  const start = performance.now() + 350;
  const duration = 1500;
  el.textContent = format(from);
  const step = (now: number) => {
    const t = Math.min(1, Math.max(0, (now - start) / duration));
    if (t < 1) {
      el.textContent = format(from + (to - from) * easeOut(t));
      frames.add(requestAnimationFrame(step));
    } else {
      el.textContent = final;
    }
  };
  frames.add(requestAnimationFrame(step));
  return () => {
    el.textContent = final;
  };
}

/** The reading progress bar, where the browser cannot tie an animation to the scroll by itself. */
function progress(): (() => void) | undefined {
  const bars = Array.from(document.querySelectorAll<HTMLElement>(".tb-prog"));
  if (bars.length === 0 || CSS.supports("animation-timeline: scroll()")) return undefined;
  let frame = 0;
  const update = () => {
    frame = 0;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    for (const bar of bars) bar.style.transform = `scaleX(${ratio})`;
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  update();
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  return () => {
    window.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    cancelAnimationFrame(frame);
    for (const bar of bars) bar.style.transform = "";
  };
}

function reveal(): () => void {
  const animations: Animation[] = [];
  const frames = new Set<number>();
  const restores: Array<() => void> = [];
  const touched: Element[] = [];
  const onView = new Map<Element, () => void>();

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        io.unobserve(entry.target);
        onView.get(entry.target)?.();
      }
    },
    { threshold: 0.1 },
  );
  const later = (el: Element, run: () => void) => {
    onView.set(el, run);
    io.observe(el);
  };
  const fresh = (selector: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(`${selector}:not([${SEEN}])`)).map((el) => {
      el.setAttribute(SEEN, "");
      touched.push(el);
      return el;
    });

  for (const el of fresh(".tb-stg")) {
    if (!startsBelow(el)) continue;
    el.setAttribute(HELD, "");
    later(el, () => {
      el.removeAttribute(HELD);
      animations.push(...rise(Array.from(el.children)));
    });
  }
  for (const el of fresh(".tb-bars")) {
    const bars = Array.from(el.querySelectorAll(".tb-grow"));
    if (startsBelow(el)) {
      el.setAttribute(HELD, "");
      later(el, () => {
        el.removeAttribute(HELD);
        animations.push(...grow(bars, 1000, 0, 50));
      });
    } else {
      animations.push(...grow(bars, 1100, 300, 60));
    }
  }
  for (const el of fresh(".tb-cnt")) {
    const run = () => restores.push(countUp(el, frames));
    if (startsBelow(el)) later(el, run);
    else run();
  }

  return () => {
    io.disconnect();
    for (const animation of animations) animation.cancel();
    for (const frame of frames) cancelAnimationFrame(frame);
    for (const restore of restores) restore();
    for (const el of touched) {
      el.removeAttribute(SEEN);
      el.removeAttribute(HELD);
    }
  };
}

export function Motion() {
  const pathname = usePathname();
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    const stopProgress = progress();
    if (stopProgress) cleanups.push(stopProgress);
    if (!prefersReducedMotion() && "IntersectionObserver" in window) cleanups.push(reveal());
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
    // Each navigation brings new elements to scan.
  }, [pathname]);
  return null;
}
