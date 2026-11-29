"use client";

import { useEffect, useRef, useState } from "react";
import { type BenchScale, formatValue, position } from "./bench-scale";

/** How much of a chart is on screen before its bars grow in. */
const IN_VIEW = 0.35;

/**
 * The buttons of a <Bench> (components/blog/bench.tsx) and the motion of its bars. The server
 * draws the whole chart; this finds it from its own place in it and only moves what is there:
 * the bars grow in once when the chart first comes into view, "Replay in real time" grows each
 * bar for exactly the time it measured while its value counts up, and "View data" swaps the
 * chart for its table. With reduced motion the bars do not grow in; a replay still runs, since
 * the reader asks for it and the motion is the measurement.
 */
export function BenchControls({
  replay,
  values,
  texts,
  decimals,
  unit,
  scale,
}: {
  replay: boolean;
  /** The number each bar ends at: a row's value, or the end of its range. */
  values: number[];
  /** What each row reads at rest: its value, or "4 to 98 ms" for a range. */
  texts: string[];
  decimals: number[];
  unit: string;
  scale: BenchScale;
}) {
  const self = useRef<HTMLSpanElement>(null);
  const frame = useRef(0);
  const [data, setData] = useState(false);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  const root = () => self.current?.closest<HTMLElement>(".b-bench") ?? null;

  // Grow in once, when first seen. A chart already on screen when the page wakes up stays as it
  // was drawn: shrinking it to grow it again would flash.
  useEffect(() => {
    const el = root();
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) return;
    const box = el.getBoundingClientRect();
    if (box.top < innerHeight && box.bottom > 0) return;
    el.dataset.motion = "armed";
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        if (el.dataset.motion === "armed") el.dataset.motion = "enter";
      },
      { threshold: IN_VIEW },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const parts = () => {
    const el = root();
    if (!el) return undefined;
    const rows = [...el.querySelectorAll<HTMLElement>(".b-bench-row")];
    return { el, rows, bars: rows.map((row) => row.querySelector<HTMLElement>(".b-bench-bar")), texts: rows.map((row) => row.querySelector<HTMLElement>(".b-bench-value")) };
  };

  // Every bar and value back to what the server drew.
  const settle = () => {
    const p = parts();
    if (!p) return;
    p.rows.forEach((row, i) => {
      p.bars[i]?.style.removeProperty("--b-grow");
      const text = p.texts[i];
      if (text) text.textContent = texts[i]!;
      row.removeAttribute("data-done");
    });
    p.el.dataset.motion = "still";
  };

  const stop = () => {
    cancelAnimationFrame(frame.current);
    setRunning(false);
    settle();
  };

  // One clock for every bar: at each frame, a bar is as long as the time gone by, up to its value,
  // and its value shows that time, rounded down so it never reads as done before it is.
  const start = () => {
    const p = parts();
    if (!p) return;
    cancelAnimationFrame(frame.current);
    const perUnit = unit === "s" ? 1000 : 1;
    const ends = values.map((v) => position(scale, v));
    p.el.dataset.motion = "replay";
    p.rows.forEach((row, i) => {
      row.removeAttribute("data-done");
      p.bars[i]?.style.setProperty("--b-grow", "0");
      const text = p.texts[i];
      if (text) text.textContent = formatValue(0, decimals[i]!, unit);
    });
    setRunning(true);
    setElapsed(0);
    let t0 = -1;
    const tick = (now: number) => {
      if (t0 < 0) t0 = now;
      const t = (now - t0) / perUnit;
      let done = true;
      p.rows.forEach((row, i) => {
        const v = values[i]!;
        if (row.hasAttribute("data-done")) return;
        const text = p.texts[i];
        if (t >= v) {
          p.bars[i]?.style.setProperty("--b-grow", "1");
          if (text) text.textContent = texts[i]!;
          row.setAttribute("data-done", "");
          return;
        }
        done = false;
        const grow = ends[i]! > 0 ? position(scale, t) / ends[i]! : 1;
        p.bars[i]?.style.setProperty("--b-grow", String(grow));
        const step = 10 ** decimals[i]!;
        if (text) text.textContent = formatValue(Math.floor(t * step) / step, decimals[i]!, unit);
      });
      setElapsed(t);
      if (done) {
        setRunning(false);
        p.el.dataset.motion = "still";
        return;
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  };

  const toggleData = () => {
    const el = root();
    if (!el) return;
    if (running) stop();
    const next = !data;
    setData(next);
    if (next) el.dataset.view = "data";
    else delete el.dataset.view;
  };

  const clock = formatValue(elapsed, unit === "s" ? 1 : 0, unit);

  return (
    <span ref={self} className="b-bench-controls">
      {replay ? (
        <button type="button" className="b-bench-action" data-running={running || undefined} disabled={data} onClick={running ? stop : start}>
          {running ? (
            <>
              <span className="b-bench-stop" aria-hidden />
              Stop
              <span className="b-bench-clock">{clock}</span>
            </>
          ) : (
            <>
              <span className="b-bench-play" aria-hidden />
              Replay in real time
            </>
          )}
        </button>
      ) : null}
      <button type="button" className="b-bench-action" onClick={toggleData}>
        {data ? "View chart" : "View data"}
      </button>
    </span>
  );
}
