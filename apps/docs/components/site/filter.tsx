"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";

export interface FilterOption {
  key: string;
  label: string;
  count: number;
  /** What a screen reader hears after picking it: "12 versions shown". */
  status: string;
  /** Extra classes of its button, such as a palette (tb-pal-w). */
  className?: string;
}

/**
 * A list under its heading with a filter of toggle buttons (All, then one per kind). The pick
 * sets data-f on the wrapper, for CSS rules that hide what does not match (the releases). With
 * `items`, a selector, the filter also hides each matching element whose space separated
 * data-keys does not name the pick, so a new kind needs no CSS (the blog's tags). Without
 * JavaScript everything stays on screen.
 */
export function Filter({
  heading,
  label,
  options,
  items,
  className,
  barClassName,
  groupClassName,
  children,
}: {
  heading: ReactNode;
  label: string;
  options: FilterOption[];
  items?: string;
  className: string;
  barClassName: string;
  groupClassName: string;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const all = options[0]?.key ?? "all";
  const [on, setOn] = useState(all);
  const [picked, setPicked] = useState(false);
  const status = options.find((option) => option.key === on)?.status ?? "";

  useEffect(() => {
    if (!items || !root.current) return;
    for (const item of root.current.querySelectorAll<HTMLElement>(items)) {
      const keys = (item.dataset.keys ?? "").split(" ");
      item.hidden = on !== all && !keys.includes(on);
    }
  }, [items, on, all]);

  return (
    <div ref={root} className={className} data-f={on}>
      <div className={barClassName}>
        {heading}
        <div role="group" aria-label={label} className={groupClassName}>
          {options.map((option) => (
            <button
              key={option.key}
              type="button"
              className={option.className ? `tb-fb ${option.className}` : "tb-fb"}
              aria-pressed={on === option.key}
              onClick={() => {
                setOn(option.key);
                setPicked(true);
              }}
            >
              {option.label} <small>{option.count}</small>
            </button>
          ))}
        </div>
      </div>
      <p aria-live="polite" className="tb-sr">
        {picked ? status : ""}
      </p>
      {children}
    </div>
  );
}
