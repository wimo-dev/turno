"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";

export interface ThreadItem {
  id: string;
  title: ReactNode;
  /** 2 for a section, 3 for a part of one. */
  depth: number;
}

/**
 * The blue thread of a post: its table of contents and its reading progress at once. Each
 * section hangs on the line as a knot, each part of one as a tick; as the reader goes down, the
 * line fills with blue to the reading position, the knots it passed fill, and every section on
 * screen reads in ink. Exactly one item is current, in bold: the last heading at or above the
 * reading position, or none before the first heading reaches it. After a click on an item, that
 * item stays current once the scroll settles, until the reader scrolls on. Under 900px the same
 * list folds into a bar under the site header, with a progress hairline and the current section,
 * which opens the list.
 *
 * The reading position is a line 30% down the window; near the end of the page it slides to
 * the bottom, so the thread is full when the reader reaches the end. Styles: app/blog.css.
 */
export function Thread({ items, back }: { items: ThreadItem[]; back: { href: string; label: string } }) {
  const railRef = useRef<HTMLOListElement>(null);
  const barRef = useRef<HTMLDetailsElement>(null);
  const [current, setCurrent] = useState(-1);
  // The item the reader clicked: current while the jump scrolls and after it settles, until the
  // reader scrolls on their own. A heading near the end of the page cannot reach the reading
  // line, and a short section lets the next heading pass it too, so position alone would pick
  // another item.
  const picked = useRef<{ index: number; settled: boolean } | undefined>(undefined);
  const settleTimer = useRef<number | undefined>(undefined);
  const repaint = useRef<() => void>(() => undefined);

  useEffect(() => {
    const rail = railRef.current;
    const bar = barRef.current;
    const article = rail?.closest("article");
    const prose = article?.querySelector(".b-prose");
    if (!rail || !bar || !article || !prose) return;
    const lists = [rail, bar.querySelector("ol")].filter((list): list is HTMLOListElement => list !== null);
    let frame = 0;

    const update = () => {
      frame = 0;
      const view = window.innerHeight;
      const navBottom = document.getElementById("nd-nav")?.getBoundingClientRect().bottom ?? 56;
      const remaining = Math.max(0, document.documentElement.scrollHeight - view - window.scrollY);
      const reach = view * 0.7;
      const reading = view * 0.3 + reach * (1 - Math.min(1, remaining / reach));

      const starts = items.map((item) => document.getElementById(item.id)?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY);
      const top = prose.getBoundingClientRect().top;
      const end = article.getBoundingClientRect().bottom;
      // Where each section ends: a section at the next section, a part at the next heading.
      const ends = items.map((item, i) => {
        const next = items.findIndex((other, j) => j > i && (item.depth === 3 || other.depth <= item.depth));
        return next === -1 ? end : starts[next]!;
      });

      // The knots on the rail, in the rail's own coordinates, and the line from its top to its foot.
      // On a phone the rail is hidden and the bar's hairline spaces the sections evenly instead.
      const box = rail.getBoundingClientRect();
      const height = box.height || 1;
      const knots = box.height
        ? [...rail.querySelectorAll<HTMLElement>(".b-knot")].map((knot) => {
            const r = knot.getBoundingClientRect();
            return r.top + r.height / 2 - box.top;
          })
        : items.map((_, i) => (i + 1) / (items.length + 1));
      const points: [number, number][] = [[top, 0], ...starts.map((start, i): [number, number] => [start, knots[i] ?? 0]), [end, height]];
      let fill = 0;
      if (reading >= end) fill = height;
      else
        for (let i = 0; i < points.length - 1; i++) {
          const [a, ya] = points[i]!;
          const [b, yb] = points[i + 1]!;
          if (reading < a) break;
          fill = reading >= b ? yb : ya + ((reading - a) / Math.max(1, b - a)) * (yb - ya);
        }
      const progress = fill / height;
      for (const list of lists) list.style.setProperty("--b-progress", progress.toFixed(4));
      bar.style.setProperty("--b-progress", progress.toFixed(4));

      let last = -1;
      items.forEach((_, i) => {
        const passed = reading >= starts[i]!;
        if (passed) last = i;
        const inView = starts[i]! < view && ends[i]! > navBottom;
        for (const list of lists) {
          const li = list.children[i] as HTMLElement | undefined;
          if (!li) continue;
          li.toggleAttribute("data-passed", passed);
          li.toggleAttribute("data-in-view", inView);
        }
      });
      setCurrent(picked.current ? picked.current.index : last);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    repaint.current = schedule;
    // A scroll after the jump settled is the reader's own: position decides again.
    const onScroll = () => {
      const pick = picked.current;
      if (pick?.settled) picked.current = undefined;
      else if (pick) {
        window.clearTimeout(settleTimer.current);
        settleTimer.current = window.setTimeout(() => {
          pick.settled = true;
        }, 150);
      }
      schedule();
    };
    // The wheel, a touch or a key also hand it back at once, even while the jump still scrolls.
    const release = () => {
      if (!picked.current) return;
      picked.current = undefined;
      schedule();
    };

    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", release, { passive: true });
    window.addEventListener("touchstart", release, { passive: true });
    window.addEventListener("keydown", release);
    window.addEventListener("resize", schedule);
    // Images and fonts that load late move the headings.
    const resize = new ResizeObserver(schedule);
    resize.observe(article);
    // The bar's list closes when the reader taps outside it.
    const outside = (event: PointerEvent) => {
      if (bar.open && !bar.contains(event.target as Node)) bar.open = false;
    };
    document.addEventListener("pointerdown", outside);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settleTimer.current);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", release);
      window.removeEventListener("touchstart", release);
      window.removeEventListener("keydown", release);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("pointerdown", outside);
      resize.disconnect();
    };
  }, [items]);

  // A jump that does not scroll (the heading is already in place) settles at once.
  const pick = (index: number) => {
    picked.current = { index, settled: false };
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      if (picked.current?.index === index) picked.current.settled = true;
    }, 150);
    setCurrent(index);
    repaint.current();
  };

  const entries = (onPick?: () => void) =>
    items.map((item, i) => (
      <li key={item.id} className="b-thread-item" data-depth={item.depth}>
        <a
          href={`#${item.id}`}
          aria-current={i === current ? "location" : undefined}
          onClick={() => {
            pick(i);
            onPick?.();
          }}
        >
          <span aria-hidden className="b-knot" />
          <span className="b-thread-label">{item.title}</span>
        </a>
      </li>
    ));

  const close = () => {
    if (barRef.current) barRef.current.open = false;
  };

  return (
    <>
      <nav aria-label="Contents" className="b-thread">
        <Link href={back.href} className="b-back">
          <span aria-hidden>←</span> {back.label}
        </Link>
        <ol ref={railRef} className="b-thread-list">
          {entries()}
        </ol>
      </nav>
      <details
        ref={barRef}
        className="b-bar"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !barRef.current?.open) return;
          close();
          barRef.current.querySelector("summary")?.focus();
        }}
      >
        <summary className="b-bar-head">
          <span className="b-bar-step" aria-hidden>
            {current >= 0 ? `${current + 1}/${items.length}` : `${items.length}`}
          </span>
          <span className="b-bar-name">
            <span className="b-sr">Contents: </span>
            {current >= 0 ? items[current]!.title : "Contents"}
          </span>
          <span aria-hidden className="b-bar-chevron" />
          <span aria-hidden className="b-bar-progress" />
        </summary>
        <nav aria-label="Contents" className="b-bar-panel">
          <ol className="b-thread-list">{entries(close)}</ol>
        </nav>
      </details>
    </>
  );
}
