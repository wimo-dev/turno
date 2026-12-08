/**
 * The four engines of docs/browser/engines, each with its flag and the one line the page gives
 * it. The small pictures are decorative: a window with a profile, text only, your own Chrome with
 * the agent connected, another browser on its own profile.
 */
type Engine = { name: string; flag: string; line: string; picture: "chrome" | "read" | "attach" | "camoufox" };

const ENGINES: Engine[] = [
  { name: "Chrome (default)", flag: "nothing, or --engine chrome", line: "everything: the identity's own profile, headed", picture: "chrome" },
  { name: "Read mode", flag: "--engine lightpanda", line: "reading pages fast and with little memory, on Lightpanda", picture: "read" },
  { name: "Attach", flag: "--attach auto", line: "working in the Chrome you already have open and signed in", picture: "attach" },
  { name: "Camoufox", flag: "--engine camoufox", line: "a Firefox build, on its own profile", picture: "camoufox" },
];

const fg = "var(--color-fd-foreground)";
const border = "var(--color-fd-border)";
const surface = "var(--color-fd-background)";

function Picture({ kind }: { kind: Engine["picture"] }) {
  const round = kind === "camoufox" ? 9 : 4;
  return (
    <svg viewBox="0 0 64 44" aria-hidden className="h-11 w-16 shrink-0">
      <rect x="1" y="3" width="50" height="38" rx={round} fill={surface} stroke={fg} strokeOpacity="0.45" />
      <line x1="1" y1="11" x2="51" y2="11" stroke={border} />
      {[6, 10, 14].map((cx) => (
        <circle key={cx} cx={cx} cy="7" r="1.3" fill={fg} fillOpacity="0.35" />
      ))}
      {kind === "read" ? (
        // Text only: Lightpanda lays out no page.
        [17, 23, 29, 35].map((y, i) => <line key={y} x1="7" y1={y} x2={i % 2 ? 34 : 44} y2={y} stroke={fg} strokeOpacity="0.45" strokeWidth="2" strokeLinecap="round" />)
      ) : (
        <>
          <rect x="7" y="16" width="20" height="13" rx="2" fill="var(--turno-1)" />
          <line x1="7" y1="34" x2="40" y2="34" stroke={fg} strokeOpacity="0.35" strokeWidth="2" strokeLinecap="round" />
        </>
      )}
      {kind === "chrome" ? <circle cx="51" cy="35" r="7" fill="var(--tone-work)" /> : null}
      {kind === "camoufox" ? <circle cx="51" cy="35" r="7" fill="var(--tone-third)" /> : null}
      {kind === "attach" ? (
        <>
          <line x1="51" y1="22" x2="62" y2="22" stroke="var(--tone-keep)" strokeWidth="1.6" />
          <circle cx="51" cy="22" r="3" fill="var(--tone-keep)" />
        </>
      ) : null}
    </svg>
  );
}

export function EngineCards() {
  return (
    <figure
      aria-label="The four engines and what each is for: Chrome, the default, for everything; read mode, for reading pages fast and with little memory on Lightpanda; attach, for working in the Chrome you already have open and signed in; Camoufox, a Firefox build on its own profile"
      className="@container not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="grid gap-3 @lg:grid-cols-2">
        {ENGINES.map((e) => (
          <div key={e.name} className="flex gap-3 rounded-lg border bg-fd-background p-3">
            <Picture kind={e.picture} />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-fd-foreground">{e.name}</div>
              <div className="font-mono text-xs break-all text-fd-muted-foreground">{e.flag}</div>
              <div className="mt-1 text-xs text-fd-foreground">{e.line}</div>
            </div>
          </div>
        ))}
      </div>
    </figure>
  );
}
