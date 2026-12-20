/**
 * Several agent sessions on one identity's Chrome, each holding its own tabs
 * (docs/browser/sharing). A session's color and border style mark its tabs, so color alone
 * never says which session holds a tab.
 */
const SESSIONS = [
  { tone: "var(--tone-work)", soft: "var(--tone-work-soft)", line: "solid" },
  { tone: "var(--tone-personal)", soft: "var(--tone-personal-soft)", line: "dashed" },
  { tone: "var(--tone-third)", soft: "var(--tone-third-soft)", line: "dotted" },
] as const;

// Which session holds each tab, left to right; a fixed strip, so the order never changes.
const HOLDERS = [0, 0, 1, 2, 2, 1];

function Lock({ color }: { color: string }) {
  return (
    <svg viewBox="0 0 10 12" aria-hidden className="h-3 w-2.5" style={{ color }}>
      <path d="M 2.5 5 V 3.5 a 2.5 2.5 0 0 1 5 0 V 5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="1" y="5" width="8" height="6.5" rx="1.2" fill="currentColor" />
    </svg>
  );
}

const note = "text-xs text-fd-muted-foreground";

export function SharedTabs() {
  return (
    <figure
      aria-label="Three agent sessions use one identity's Chrome at once through mcpd: each holds its own tabs, a call on another session's tab waits up to 10 seconds, then fails, and every session shares the same cookies, storage and signed-in accounts"
      className="not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="grid grid-cols-3 gap-2">
        {SESSIONS.map(({ tone, soft, line }, i) => (
          <div key={i} className="flex items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-center text-xs font-medium text-fd-foreground" style={{ borderColor: tone, borderStyle: line, borderWidth: 2, backgroundColor: soft }}>
            <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: tone }} />
            agent session
          </div>
        ))}
      </div>

      <div className="my-2 flex items-center justify-center gap-2">
        <svg viewBox="0 0 12 22" aria-hidden className="h-5 w-3 text-fd-muted-foreground">
          <line x1="6" y1="0" x2="6" y2="16" stroke="currentColor" strokeWidth="1.3" />
          <path d="M 2 15 L 6 21 L 10 15 Z" fill="currentColor" />
        </svg>
        <span className="font-mono text-xs text-fd-muted-foreground">mcpd</span>
      </div>

      <div className="rounded-lg border bg-fd-background p-3" style={{ borderColor: "var(--tone-keep)" }}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full px-2.5 py-0.5 font-mono text-xs font-semibold" style={{ backgroundColor: "var(--tone-keep-soft)", color: "var(--tone-keep)" }}>
            school
          </span>
          <span className="text-sm font-medium text-fd-foreground">one identity&apos;s Chrome</span>
        </div>
        <div aria-hidden className="mt-3 flex flex-wrap gap-1.5 border-b pb-px">
          {HOLDERS.map((holder, i) => {
            const { tone, soft, line } = SESSIONS[holder]!;
            return (
              <span key={i} className="flex h-7 w-12 items-center justify-center rounded-t-md border-2 border-b-0" style={{ borderColor: tone, borderStyle: line, backgroundColor: soft }}>
                <Lock color={tone} />
              </span>
            );
          })}
        </div>
        <div className={`mt-2 ${note}`}>each in its own tabs · a call on another session&apos;s tab waits up to 10 seconds, then fails</div>
      </div>

      <div className={`mt-3 ${note}`}>every session shares the identity&apos;s profile: the same cookies, storage and signed-in accounts</div>
    </figure>
  );
}
