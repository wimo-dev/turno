/**
 * Your machine as a boundary (docs/browser/what-leaves-your-machine): what never leaves stays
 * inside, and each way out is grouped under the page's own section heading, except the proxy,
 * which is named by its table row. Words from that page.
 */
const INSIDE = ["Recordings", "The reputation log", "Session exports", "The live view, on 127.0.0.1 only"];

const OUT: { group: string; items: [string, string][] }[] = [
  { group: "The sites you browse", items: [["the sites you open in the browser", "your IP address, the cookies of that identity, and what you type or submit there"]] },
  {
    group: "When something is there to answer",
    items: [
      ["Natural language actions", "the first that answers"],
      ["Captcha solving", "the solver service you name"],
    ],
  },
  { group: "A proxy", items: [["all of that identity's browser traffic", "the proxy you name"]] },
  { group: "The proxy exit check", items: [["one HTTPS request through that proxy", "at most once a day per proxy"]] },
  { group: "Commands you run", items: [["turno-browser bench", "the public test pages"]] },
  {
    group: "Chrome's own traffic",
    items: [
      ["Updates", "Google's updater"],
      ["Safe Browsing", "under the profile's own settings"],
    ],
  },
  { group: "The turno CLI", items: [["checks the npm registry", "for a newer version at most once a day"]] },
];

const note = "text-xs text-fd-muted-foreground";

// Marks a way out: a short line that crosses the boundary.
function Out() {
  return (
    <svg viewBox="0 0 20 12" aria-hidden className="mt-0.5 h-3 w-5 shrink-0 text-fd-muted-foreground">
      <line x1="0" y1="6" x2="14" y2="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M 13 2 L 19 6 L 13 10 Z" fill="currentColor" />
    </svg>
  );
}

export function MachineBoundary() {
  return (
    <figure
      aria-label="Your machine as a boundary: turno-browser has no account, no server of its own and no telemetry; recordings, the reputation log, session exports and the live view never leave; data goes out to the sites you browse, through natural language actions and captcha solving when something is there to answer, through a proxy you name, the proxy exit check, commands you run, Chrome's own traffic and the turno CLI's version check"
      className="@container not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="grid gap-4 @2xl:grid-cols-[1fr_1.5fr]">
        <div className="rounded-xl border-2 border-dashed p-3" style={{ borderColor: "var(--tone-keep)" }}>
          <div className="text-sm font-semibold text-fd-foreground">your machine</div>
          <div className="mt-2 rounded-lg border bg-fd-background px-3 py-2">
            <div className="font-mono text-xs font-semibold text-fd-foreground">turno-browser</div>
            <div className={note}>no account, no server of its own and no telemetry</div>
          </div>
          <div className="mt-3 text-xs font-medium text-fd-foreground">What never leaves</div>
          <ul className="mt-1 grid gap-1">
            {INSIDE.map((item) => (
              <li key={item} className="rounded-md px-2 py-1 text-xs text-fd-foreground" style={{ backgroundColor: "var(--tone-keep-soft)" }}>
                {item}
              </li>
            ))}
          </ul>
        </div>

        <ul className="grid content-start gap-2.5">
          {OUT.map(({ group, items }) => (
            <li key={group} className="flex gap-2">
              <Out />
              <div className="min-w-0">
                <div className="text-xs font-medium text-fd-foreground">{group}</div>
                {items.map(([what, where]) => (
                  <div key={what} className={note}>
                    <span className="text-fd-foreground">{what}</span> · {where}
                  </div>
                ))}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </figure>
  );
}
