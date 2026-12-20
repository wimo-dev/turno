/**
 * Record, the saved flow, and a replay that checks each step's element (docs/browser/flows):
 * a step whose element is another one does not run, and the replay stops. Words from that page.
 */
const STEPS = ["type an email", "type a name", "click Sign in"];

const col = "rounded-lg border bg-fd-background p-3";
const head = "text-sm font-semibold text-fd-foreground";
const note = "text-xs text-fd-muted-foreground";
const mono = "font-mono text-xs text-fd-foreground";

// Between two panels: points right side by side, down when the panels stack.
function Arrow() {
  return (
    <div className="flex items-center justify-center py-1">
      <svg viewBox="0 0 24 12" aria-hidden className="h-3 w-6 rotate-90 text-fd-muted-foreground @2xl:rotate-0">
        <line x1="0" y1="6" x2="18" y2="6" stroke="currentColor" strokeWidth="1.4" />
        <path d="M 17 2 L 23 6 L 17 10 Z" fill="currentColor" />
      </svg>
    </div>
  );
}

export function FlowReplay() {
  return (
    <figure
      aria-label="A flow is recorded with browser_record, saved with a locator and a fingerprint for each step, and replayed with browser_replay: each step's element must match its fingerprint; when its name is Delete account, not Sign in, the step does not run and the replay stops with a fresh snapshot"
      className="@container not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="grid gap-2 @2xl:grid-cols-[1fr_auto_1.2fr_auto_1.4fr]">
        <div className={col}>
          <div className={head}>record</div>
          <div className="mt-2 grid gap-1">
            <div className={mono}>browser_record</div>
            <div className={mono}>action: &quot;start&quot;</div>
            <div className={note}>the actions</div>
            <div className={mono}>action: &quot;stop&quot;</div>
          </div>
        </div>

        <Arrow />

        <div className={col}>
          <div className={head}>flow</div>
          <div className={`${note} font-mono break-all`}>flows/&lt;id&gt;/</div>
          <ol className="mt-2 grid gap-1.5">
            {STEPS.map((step, i) => (
              <li key={step} className="rounded-md border px-2 py-1">
                <div className="text-xs text-fd-foreground">
                  <span className="mr-1.5 font-mono text-fd-muted-foreground">{i + 1}</span>
                  {step}
                </div>
                <div className={note}>locator · fingerprint</div>
              </li>
            ))}
          </ol>
          <div className={`mt-2 ${note}`}>role, accessible name, label, nearest landmark, URL</div>
        </div>

        <Arrow />

        <div className={col}>
          <div className={head}>replay</div>
          <div className={mono}>browser_replay</div>
          <ol className="mt-2 grid gap-1.5">
            {STEPS.map((step, i) => {
              const last = i === STEPS.length - 1;
              return (
                <li
                  key={step}
                  className="rounded-md border px-2 py-1"
                  style={last ? { borderColor: "var(--tone-third)", backgroundColor: "var(--tone-third-soft)" } : { backgroundColor: "var(--tone-keep-soft)" }}
                >
                  <div className="flex items-baseline gap-1.5 text-xs text-fd-foreground">
                    <span aria-hidden className="font-bold" style={{ color: last ? "var(--tone-third)" : "var(--tone-keep)" }}>
                      {last ? "✕" : "✓"}
                    </span>
                    <span className="font-mono text-fd-muted-foreground">{i + 1}</span>
                    {step}
                  </div>
                  {last ? (
                    <div className="mt-1 grid gap-0.5">
                      <div className={`${mono} break-words`}>its name is &quot;Delete account&quot;, not &quot;Sign in&quot;</div>
                      <div className={note}>the step does not run</div>
                    </div>
                  ) : (
                    <div className={note}>must match</div>
                  )}
                </li>
              );
            })}
          </ol>
          <div className={`mt-2 ${note}`}>the replay stops · a fresh snapshot</div>
        </div>
      </div>
    </figure>
  );
}
