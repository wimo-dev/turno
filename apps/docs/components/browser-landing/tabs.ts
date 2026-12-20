"use client";

import { type KeyboardEvent, useId } from "react";

/**
 * The props of a tab list with automatic activation: one tab in the Tab order (the selected one),
 * the arrow keys, Home and End move to a tab and select it. Each tab controls its own panel,
 * unless `onePanel` is set, where every tab controls the same panel.
 */
export function useTabList<T extends string>(ids: readonly T[], selected: T, select: (id: T) => void, onePanel = false) {
  const base = useId();
  const tabId = (id: T) => `${base}-tab-${id}`;
  const panelId = (id: T) => (onePanel ? `${base}-panel` : `${base}-panel-${id}`);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const at = ids.indexOf(selected);
    const last = ids.length - 1;
    const to =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? at >= last
          ? 0
          : at + 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? at <= 0
            ? last
            : at - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : -1;
    const next = ids[to];
    if (to < 0 || next === undefined) return;
    event.preventDefault();
    select(next);
    document.getElementById(tabId(next))?.focus();
  };

  return {
    list: { role: "tablist" as const, onKeyDown },
    tab: (id: T) => ({
      role: "tab" as const,
      id: tabId(id),
      "aria-selected": id === selected,
      "aria-controls": panelId(id),
      tabIndex: id === selected ? 0 : -1,
    }),
    panel: (id: T) => ({
      role: "tabpanel" as const,
      id: panelId(id),
      "aria-labelledby": tabId(id),
    }),
  };
}
