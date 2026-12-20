"use client";

import { type ComponentProps, useEffect, useRef } from "react";
import { useFigureText } from "./use-figure-text";

/**
 * Marks the edges of a sideways scroller that hide more, for the shadow cue of app/blog.css:
 * `data-more-start` and `data-more-end` on the nearest `[data-edges]` around it, plus
 * `data-overflow` while its content is wider than it. The scroller takes the keyboard only while
 * there is something to scroll, so a table that fits is not an extra tab stop.
 */
export function useScrollEdges<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const scroller = ref.current;
    const frame = scroller?.closest<HTMLElement>("[data-edges]");
    if (!scroller || !frame) return;
    const update = () => {
      const max = scroller.scrollWidth - scroller.clientWidth;
      frame.toggleAttribute("data-overflow", max > 1);
      frame.toggleAttribute("data-more-start", scroller.scrollLeft > 1);
      frame.toggleAttribute("data-more-end", scroller.scrollLeft < max - 1);
      scroller.tabIndex = max > 1 ? 0 : -1;
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    const resize = new ResizeObserver(update);
    resize.observe(scroller);
    if (scroller.firstElementChild) resize.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener("scroll", update);
      resize.disconnect();
    };
  }, []);
  return ref;
}

/**
 * A Markdown table: it keeps the text column and scrolls sideways inside it when it is wider,
 * with a shadow on the edge that hides columns. A column the author right-aligns (`---:`) is
 * numeric, which the CSS sets in tabular figures.
 */
export function PostTable(props: ComponentProps<"table">) {
  const t = useFigureText();
  const ref = useScrollEdges<HTMLDivElement>();
  return (
    <div className="b-table" data-edges="">
      <div ref={ref} className="b-table-scroll" role="region" aria-label={t.table}>
        <table {...props} />
      </div>
    </div>
  );
}
