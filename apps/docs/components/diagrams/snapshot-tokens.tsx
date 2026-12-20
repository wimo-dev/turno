import type { CSSProperties } from "react";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * The snapshot token table of docs/browser/actions as before and after bars: the full snapshot
 * (the baseline, neutral) and what the agent gets (the accent), for each page, on one scale (the
 * largest full snapshot). The labels and numbers are the table's; each value is written at the
 * end of its bar.
 */
const ROWS: { page: string; full: number; fullText: string; gets: number; getsText: string; note?: string }[] = [
  { page: "Hacker News front page", full: 12238, fullText: "12,238", gets: 3786, getsText: "3,786 (-69%)" },
  { page: "GitHub repository page", full: 18879, fullText: "18,879", gets: 7721, getsText: "7,721 (-59%)" },
  { page: "Wikipedia search results", full: 5842, fullText: "5,842", gets: 3040, getsText: "3,040 (-48%)" },
  {
    page: "Wikipedia article (Python)",
    full: 128673,
    fullText: "128,673",
    gets: 849,
    getsText: "849 (-99%)",
    note: "a table of contents of 849 (-99%), then about 2,200 per part read",
  },
];

const MAX = 128673;

// The track leaves 104 px for the value, so the longest bar and its number fit.
const ROW = { "--nm": "170px", "--lab": "104px" } as CSSProperties;

function Bar({ value, text, tone }: { value: number; text: string; tone: string }) {
  return (
    <div className={s.hb} style={{ "--r": value / MAX } as CSSProperties}>
      <span className={`${s.fill} ${tone} tb-grow`} aria-hidden="true" />
      <span className={s.val}>{text}</span>
    </div>
  );
}

export function SnapshotTokens() {
  return (
    <DiagramFrame
      title="Snapshot tokens"
      bars
      description="Snapshot tokens per page, full and what the agent gets, measured on 2026-11-25: Hacker News front page 12,238 to 3,786; GitHub repository page 18,879 to 7,721; Wikipedia search results 5,842 to 3,040; Wikipedia article (Python) 128,673 to a table of contents of 849"
    >
      <div className={s.fh}>
        <span className={s.full}>
          <span className={s.em}>tokens</span> · pnpm bench:snapshot --public · 2026-11-25
        </span>
        <span className={s.lg}>
          <i className={s.c0} aria-hidden="true" />
          Full
        </span>
        <span className={s.lg}>
          <i className={s.c1} aria-hidden="true" />
          What the agent gets
        </span>
      </div>
      {ROWS.map((row) => (
        <div key={row.page} className={s.pb} style={ROW}>
          <span className={s.nm}>{row.page}</span>
          <div className={s.bs}>
            <Bar value={row.full} text={row.fullText} tone={s.c0} />
            <Bar value={row.gets} text={row.getsText} tone={s.c1} />
          </div>
          {row.note ? <span className={s.pbNote}>{row.note}</span> : null}
        </div>
      ))}
    </DiagramFrame>
  );
}
