import type { CSSProperties } from "react";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * The memory table of docs/browser/tabs ("What it saves") as bars on one scale: each bar is the
 * row's figure over the largest one. The numbers and labels are the table's, not computed here.
 * The defaults are the baseline (neutral), low is the subject (the accent); each row's name says
 * which it is.
 */
const ROWS: { session: string; mb: number; value: string; low: boolean }[] = [
  { session: "Defaults, 5 tabs open", mb: 875, value: "about 875 MB", low: false },
  { session: "Defaults, 5 tabs, the 4 in the background parked", mb: 765, value: "about 765 MB", low: false },
  { session: "Defaults, 5 tabs, 4 parked, back/forward cache off", mb: 485, value: "about 485 MB", low: false },
  { session: "Low, while the agent works (2 tabs)", mb: 385, value: "about 385 MB", low: true },
  { session: "Low, 2 minutes later (the other tab parked)", mb: 315, value: "about 315 MB", low: true },
  { session: "Low, 5 minutes without a call", mb: 0, value: "Chrome closed: 0 MB", low: true },
];

const MAX = 875;

export function TabMemory() {
  return (
    <DiagramFrame
      title="What it saves"
      bars
      description="Chrome's memory for each session of the table, measured on 2026-11-30: about 875, 765 and 485 MB with the defaults, about 385 and 315 MB with low, and 0 MB once Chrome closed"
    >
      <div className={s.fh}>
        <span>
          <span className={s.em}>Chrome&apos;s memory</span> · the median of five runs · 2026-11-30 · Chrome 158 headless
        </span>
      </div>
      {ROWS.map((row) => (
        // The track leaves 150 px for the value, so the longest bar and its number fit.
        <div key={row.session} className={s.pb} style={{ "--nm": "230px", "--lab": "150px" } as CSSProperties}>
          <span className={s.nm}>{row.session}</span>
          <div className={s.hb} style={{ "--r": row.mb / MAX } as CSSProperties}>
            <span className={`${s.fill} ${row.low ? s.c1 : s.c0} tb-grow`} aria-hidden="true" />
            <span className={s.val}>{row.value}</span>
          </div>
        </div>
      ))}
    </DiagramFrame>
  );
}
