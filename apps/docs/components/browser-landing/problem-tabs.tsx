"use client";

import type { ReactNode } from "react";
import { CHAPTERS, type ChapterId } from "./data";
import s from "./problems.module.css";
import { useLanding } from "./state";
import { useTabList } from "./tabs";

/**
 * The five problems as a tab list and the panel of the one picked. The cards and the panels are
 * rendered on the server (problems.tsx); this only picks. Picking a problem also sets the moment
 * of the hero's window, and stops the moments from moving on by themselves.
 */
export function ProblemTabs({ label, cards, panels }: { label: string; cards: Record<ChapterId, ReactNode>; panels: Record<ChapterId, ReactNode> }) {
  const { chapter, pickChapter } = useLanding();
  const tabs = useTabList(CHAPTERS, chapter, pickChapter);
  return (
    <>
      <div {...tabs.list} aria-label={label} className={s.cards} data-reveal="rvg">
        {CHAPTERS.map((id) => (
          <button key={id} type="button" className={s.card} {...tabs.tab(id)} onClick={() => pickChapter(id)}>
            {cards[id]}
          </button>
        ))}
      </div>
      <div className={s.panels}>
        {CHAPTERS.map((id) => (
          <div key={id} className={s.panel} {...tabs.panel(id)} tabIndex={0} hidden={id !== chapter}>
            {panels[id]}
          </div>
        ))}
      </div>
    </>
  );
}
