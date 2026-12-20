"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";

/** The keys that scroll the page: only these hand a pick back to the reading position. */
const SCROLL_KEYS = new Set([" ", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);
/** Where a key does its own work instead of scrolling the page: fields, sliders, a details toggle. */
const KEY_OWNERS = "input, textarea, select, summary";
/** How long the page must stay still before a jump counts as settled, in milliseconds. */
const SETTLE_MS = 150;
/** How far, in pixels, a heading may sit from where an anchor jump leaves it and still count. */
const ANCHOR_SLACK = 4;

export interface ThreadItem {
  id: string;
  title: ReactNode;
  /** 2 for a section, 3 for a part of one. */
  depth: number;
}

/**
 * The contents of a post in the rail, as the canvas's "in this post" box, and its reading
 * progress. Each section has a square that fills with the accent once the reader passes it, each
 * part of one sits indented, and every section on screen reads in ink; --b-progress carries how
 * far the reader is. Exactly one item is current, tinted: the last heading at or above the
 * reading position, or none before the first heading reaches it. After a click on an item, that
 * item stays current once the scroll settles, until the reader scrolls on. When the page opens or
 * moves to a `#heading`, that item is picked the same way, but it stays only if the heading
 * settles where an anchor jump leaves it (at its scroll margin from the top of the window, or
 * below that line with the page at its bottom): a reload, Back to the post, or back and forward
 * between two headings restore a scroll position instead, and then position decides. A click
 * with Cmd, Ctrl, Shift or Alt, or with a button other than the primary, opens or saves the link
 * instead of jumping here, so it picks nothing. Under 900px the same list folds into a bar under
 * the site header, with a progress hairline and the current section, which opens the list; a tap
 * on the bar keeps the pick.
 *
 * The reading position is a line 30% down the window; near the end of the page it slides to
 * the bottom, so the progress is full when the reader reaches the end. Styles: app/blog.css.
 */
export function Thread({ items, heading, contents }: { items: ThreadItem[]; heading: string; contents: string }) {
  const railRef = useRef<HTMLOListElement>(null);
  const barRef = useRef<HTMLDetailsElement>(null);
  const [current, setCurrent] = useState(-1);
  // The item the reader clicked, or the heading the URL names: current while the jump scrolls and
  // after it settles, until the reader scrolls on their own. A heading near the end of the page
  // cannot reach the reading line, and a short section lets the next heading pass it too, so
  // position alone would pick another item.
  const picked = useRef<{ index: number; settled: boolean; fromHash: boolean } | undefined>(undefined);
  const settleTimer = useRef<number | undefined>(undefined);
  const pickRef = useRef<(index: number, fromHash?: boolean) => void>(() => undefined);
  // The last `location.hash` handled, so a rerun of the effect (new items after router.refresh()
  // or Fast Refresh) does not pick the same heading again after the reader scrolled away.
  const handledHash = useRef<string | undefined>(undefined);

  useEffect(() => {
    // A pick kept from the items before this run may point past the end of the new ones.
    if (picked.current && picked.current.index >= items.length) picked.current = undefined;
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
      // The site header (components/site/site-header.tsx) is sticky and as tall as --tb-header-h.
      const navBottom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--tb-header-h")) || 64;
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
    // The wheel, a touch or a key that scrolls hand the pick back at once, even while the jump
    // still scrolls.
    const release = () => {
      if (!picked.current) return;
      picked.current = undefined;
      schedule();
    };
    // A tap on the phone bar opens its list, which should show the pick, not hand it back.
    const onTouch = (event: TouchEvent) => {
      if (event.target instanceof Node && bar.contains(event.target)) return;
      release();
    };
    // Where an anchor jump leaves a heading: its top at its scroll margin from the top of the
    // window, or, for a heading too near the end to get there, still below that line with the page
    // at its bottom.
    const atAnchor = (index: number) => {
      const heading = document.getElementById(items[index]!.id);
      if (!heading) return false;
      const margin = Number.parseFloat(getComputedStyle(heading).scrollMarginTop) || 0;
      const top = heading.getBoundingClientRect().top;
      if (Math.abs(top - margin) <= ANCHOR_SLACK) return true;
      const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - ANCHOR_SLACK;
      return top > margin - ANCHOR_SLACK && atBottom;
    };
    // A pick settles once the page has been still for a moment. A pick from the hash stays only if
    // the heading is where the jump would leave it: a reload or a step through history restores a
    // scroll position instead, and then position decides.
    const arm = (pick: NonNullable<typeof picked.current>) => {
      window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(() => {
        if (picked.current !== pick) return;
        if (pick.fromHash && !atAnchor(pick.index)) release();
        else pick.settled = true;
      }, SETTLE_MS);
    };
    // A scroll after the jump settled is the reader's own: position decides again. A scroll
    // before that is the jump itself, so the wait starts over.
    const onScroll = () => {
      const pick = picked.current;
      if (pick?.settled) picked.current = undefined;
      else if (pick) arm(pick);
      schedule();
    };
    // Keys that do not scroll leave the pick alone; when Tab scrolls to the focused element, the
    // scroll handler sees that scroll like any other. A key that a field, a slider or a details
    // toggle handles, Space on a button (which presses it), or a key a handler already took does
    // not scroll the page either.
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !SCROLL_KEYS.has(event.key)) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (target.isContentEditable || target.closest(KEY_OWNERS)) return;
        if (event.key === " " && target.closest("button")) return;
      }
      release();
    };
    // The item a jump goes to is current while it scrolls and after it settles; a jump that does
    // not scroll (the heading is already in place) settles after the same short wait.
    pickRef.current = (index, fromHash = false) => {
      const pick = { index, settled: false, fromHash };
      picked.current = pick;
      arm(pick);
      setCurrent(index);
      schedule();
    };
    // A `#heading` in the URL, on load or when it changes (a link, back and forward), is a pick
    // too. A hash that names something else scrolls the page elsewhere, so position decides. On a
    // rerun of this effect, a hash already handled is left alone.
    const fromHash = (event?: HashChangeEvent) => {
      const hash = window.location.hash;
      if (!event && hash === handledHash.current) return;
      handledHash.current = hash;
      let id = hash.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        // A malformed escape stays as written.
      }
      const index = id ? items.findIndex((item) => item.id === id) : -1;
      if (index < 0) return release();
      // A click on an item sets the hash too: that pick stays a click's.
      const pick = picked.current;
      if (pick && !pick.fromHash && pick.index === index) return;
      pickRef.current(index, true);
    };

    update();
    // A rerun of this effect cleared the timer of a pick that had not settled yet.
    if (picked.current && !picked.current.settled) arm(picked.current);
    fromHash();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", release, { passive: true });
    window.addEventListener("touchstart", onTouch, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", fromHash);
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
      window.removeEventListener("touchstart", onTouch);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("hashchange", fromHash);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("pointerdown", outside);
      resize.disconnect();
    };
  }, [items]);

  const entries = (onPick?: () => void) =>
    items.map((item, i) => (
      <li key={item.id} className="b-thread-item" data-depth={item.depth}>
        <a
          href={`#${item.id}`}
          aria-current={i === current ? "location" : undefined}
          onClick={(event) => {
            // A click that opens or saves the link does not scroll this page, so nothing is picked.
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            pickRef.current(i);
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
  // `current` can name an index from before the items changed until the effect runs again.
  const currentItem = current >= 0 ? items[current] : undefined;

  return (
    <>
      <nav aria-label={contents} className="b-thread">
        <p className="b-thread-head" aria-hidden>
          <span>{heading}</span>
          <span>{items.length}</span>
        </p>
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
            {currentItem ? `${current + 1}/${items.length}` : `${items.length}`}
          </span>
          <span className="b-bar-name">
            <span className="tb-sr">{contents}: </span>
            {currentItem ? currentItem.title : contents}
          </span>
          <span aria-hidden className="b-bar-chevron" />
          <span aria-hidden className="b-bar-progress" />
        </summary>
        <nav aria-label={contents} className="b-bar-panel">
          <ol className="b-thread-list">{entries(close)}</ol>
        </nav>
      </details>
    </>
  );
}
