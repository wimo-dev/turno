/**
 * The snapshot token table of docs/browser/actions as before and after bars: the full snapshot
 * and what the agent gets, for each page, on one scale (the largest full snapshot). The labels
 * and numbers are the table's.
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
const FULL = "var(--turno-1)";
const GETS = "var(--turno-4)";

function Bar({ value, text, color }: { value: number; text: string; color: string }) {
  return (
    <div className="flex items-center gap-2">
      {/* The track leaves 7rem for the number, so the longest bar and its number fit. */}
      <span aria-hidden className="h-3 shrink-0 rounded-sm" style={{ width: `calc((100% - 7rem) * ${value / MAX})`, minWidth: "2px", backgroundColor: color }} />
      <span className="font-mono text-xs whitespace-nowrap text-fd-foreground">{text}</span>
    </div>
  );
}

export function SnapshotTokens() {
  return (
    <figure
      aria-label="Snapshot tokens per page, full and what the agent gets, measured on 2026-11-25: Hacker News front page 12,238 to 3,786; GitHub repository page 18,879 to 7,721; Wikipedia search results 5,842 to 3,040; Wikipedia article (Python) 128,673 to a table of contents of 849"
      className="not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fd-muted-foreground">
        <span>
          <span className="font-medium text-fd-foreground">tokens</span> · <span className="font-mono">pnpm bench:snapshot --public</span> · 2026-11-25
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="inline-block size-2.5 rounded-sm" style={{ backgroundColor: FULL }} />
          Full
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="inline-block size-2.5 rounded-sm" style={{ backgroundColor: GETS }} />
          What the agent gets
        </span>
      </div>
      <div className="mt-3 grid gap-3">
        {ROWS.map((row) => (
          <div key={row.page}>
            <div className="text-xs font-medium text-fd-foreground">{row.page}</div>
            <div className="mt-1 grid gap-1">
              <Bar value={row.full} text={row.fullText} color={FULL} />
              <Bar value={row.gets} text={row.getsText} color={GETS} />
            </div>
            {row.note ? <div className="mt-0.5 text-xs text-fd-muted-foreground">{row.note}</div> : null}
          </div>
        ))}
      </div>
    </figure>
  );
}
