/**
 * The life of a tab with the default limits of docs/browser/tabs: at most 8 pages, a page parked
 * after 5 minutes unused and closed after 15, and Chrome closed after 15 minutes without a call.
 * Positions on the axis are minutes over 15, so the segments keep their true proportions.
 */
const PARK = (5 / 15) * 100;

const label = "text-xs font-medium text-fd-foreground";
const note = "text-xs text-fd-muted-foreground";

export function TabLifecycle() {
  return (
    <figure
      aria-label="The default limits of an identity's Chrome on a time axis: at most 8 pages open; a page unused for 5 minutes is parked on about:blank and closes after 15 minutes; Chrome closes after 15 minutes without a tool call and opens again with the same profile on the next call"
      className="not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div>
        <div className={label}>
          At most <span className="font-mono">max</span> pages open: 8
        </div>
        <div aria-hidden className="mt-1.5 flex flex-wrap gap-1.5">
          {Array.from({ length: 8 }, (_, i) => (
            <span key={i} className="h-4 w-6 rounded-sm border" style={{ backgroundColor: "var(--turno-1)", borderColor: "var(--turno-3)" }} />
          ))}
        </div>
        <div className={`mt-1 ${note}`}>past it, the least recently used page closes (never the agent&apos;s current tab)</div>
      </div>

      <div className="mt-5 border-t border-dashed pt-4">
        <div className={label}>A page unused</div>
        <div className="mt-1.5 flex h-7 overflow-hidden rounded-md border text-xs">
          <div className="flex items-center px-2 font-medium text-white" style={{ width: `${PARK}%`, backgroundColor: "var(--turno-4)" }}>
            open
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-1 px-2 text-fd-foreground" style={{ backgroundColor: "var(--tone-keep-soft)" }}>
            <span className="font-medium">parked</span>
            <span className="truncate font-mono text-fd-muted-foreground">about:blank</span>
          </div>
        </div>
        <div className={`mt-1 text-right ${note}`}>
          <span className="font-medium text-fd-foreground">it closes</span>
        </div>

        <div className={`mt-3 ${label}`}>Chrome, without a tool call</div>
        <div className="mt-1.5 flex h-7 overflow-hidden rounded-md border text-xs">
          <div className="flex flex-1 items-center px-2 font-medium text-white" style={{ backgroundColor: "var(--turno-4)" }}>
            open
          </div>
        </div>
        <div className={`mt-1 text-right ${note}`}>
          <span className="font-medium text-fd-foreground">Chrome closes</span>; it opens again with the same profile on the next call
        </div>

        {/* The axis: ticks at 5 and 15 minutes, on the same scale as the bars above. */}
        <div className="relative mt-3 h-9 border-t">
          <span aria-hidden className="absolute top-0 h-2 border-l" style={{ left: `${PARK}%` }} />
          <span aria-hidden className="absolute top-0 right-0 h-2 border-l" />
          <span className={`absolute top-2.5 -translate-x-1/2 whitespace-nowrap ${note}`} style={{ left: `${PARK}%` }}>
            5 minutes
          </span>
          <span className={`absolute top-2.5 right-0 whitespace-nowrap ${note}`}>15 minutes</span>
        </div>
      </div>
    </figure>
  );
}
