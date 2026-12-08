/**
 * The memory table of docs/browser/tabs ("What it saves") as bars on one scale: each bar is the
 * row's figure over the largest one. The numbers and labels are the table's, not computed here.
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
    <figure
      aria-label="Chrome's memory for each session of the table, measured on 2026-11-30: about 875, 765 and 485 MB with the defaults, about 385 and 315 MB with low, and 0 MB once Chrome closed"
      className="not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="text-xs text-fd-muted-foreground">
        <span className="font-medium text-fd-foreground">Chrome&apos;s memory</span> · the median of five runs · 2026-11-30 · Chrome 158 headless
      </div>
      <div className="mt-3 grid gap-2.5">
        {ROWS.map((row) => (
          <div key={row.session}>
            <div className="text-xs text-fd-foreground">{row.session}</div>
            <div className="mt-1 flex items-center gap-2">
              {/* The track leaves 9rem for the number, so the longest bar and its number fit. */}
              <span
                aria-hidden
                className="h-3.5 shrink-0 rounded-sm"
                style={{
                  width: `calc((100% - 9rem) * ${row.mb / MAX})`,
                  minWidth: row.mb === 0 ? "2px" : undefined,
                  backgroundColor: row.low ? "var(--turno-4)" : "var(--turno-2)",
                }}
              />
              <span className="font-mono text-xs whitespace-nowrap text-fd-foreground">{row.value}</span>
            </div>
          </div>
        ))}
      </div>
    </figure>
  );
}
