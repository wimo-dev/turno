"use client";

import { type ReactNode, useState } from "react";

export interface FilterOption {
  key: string;
  label: string;
  count: number;
  /** What a screen reader hears after picking it: "12 versions shown". */
  status: string;
}

/**
 * The list of versions under its heading and the filter (All, Minor, Patch) as toggle buttons.
 * The pick sets data-f on the list, and app/docs-theme.css hides the rows of the other kind;
 * without JavaScript every row stays on screen.
 */
export function ReleaseFilter({
  heading,
  label,
  options,
  children,
}: {
  heading: ReactNode;
  label: string;
  options: FilterOption[];
  children: ReactNode;
}) {
  const [on, setOn] = useState(options[0]?.key ?? "all");
  const [picked, setPicked] = useState(false);
  const status = options.find((option) => option.key === on)?.status ?? "";
  return (
    <div className="d-rl-list" data-f={on}>
      <div className="d-rl-bar">
        {heading}
        <div role="group" aria-label={label} className="d-rl-filter">
          {options.map((option) => (
            <button
              key={option.key}
              type="button"
              className="tb-fb"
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
