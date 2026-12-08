/**
 * One identity, one Chrome profile (docs/browser/identities): each identity has its own agent
 * session, its own Chrome and its own folder of cookies and settings. Every word comes from the page.
 */
const IDENTITIES = [
  { id: "school", tone: "var(--tone-work)", soft: "var(--tone-work-soft)" },
  { id: "<id>", tone: "var(--tone-personal)", soft: "var(--tone-personal-soft)" },
];

// A short downward arrow between two boxes; it carries no text, so assistive technology skips it.
function Down() {
  return (
    <svg viewBox="0 0 12 22" aria-hidden className="mx-auto h-5 w-3 text-fd-muted-foreground">
      <line x1="6" y1="0" x2="6" y2="16" stroke="currentColor" strokeWidth="1.3" />
      <path d="M 2 15 L 6 21 L 10 15 Z" fill="currentColor" />
    </svg>
  );
}

const box = "rounded-lg border bg-fd-background px-3 py-2";
const note = "font-sans text-xs text-fd-muted-foreground";

export function IdentityProfiles() {
  return (
    <figure
      aria-label="Two browser identities, school and another one, each with its own agent sessions, its own Google Chrome and its own profile folder with cookies and settings, under ~/.local/share/turno/browser/"
      className="@container not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="grid gap-4 @md:grid-cols-2">
        {IDENTITIES.map(({ id, tone, soft }) => (
          <div key={id} className="rounded-lg border border-dashed p-3">
            <span className="inline-block rounded-full px-2.5 py-0.5 font-mono text-xs font-semibold" style={{ backgroundColor: soft, color: tone }}>
              {id}
            </span>
            <div className="mt-3">
              <div className={box}>
                <span className="text-sm font-medium text-fd-foreground">agent sessions</span>
              </div>
              <Down />
              <div className={box} style={{ borderColor: tone }}>
                <span className="text-sm font-medium text-fd-foreground">Google Chrome</span>
                <div className={note}>headed · runtime lock</div>
              </div>
              <Down />
              <div className={`${box} font-mono text-[13px] text-fd-foreground`}>
                <div className="break-all">identities/{id}</div>
                <div className={note}>profile · cookies</div>
                <div className="mt-1.5 break-all">identities/{id}.json</div>
                <div className={note}>settings</div>
              </div>
            </div>
          </div>
        ))}
      </div>
      <p className="mt-3 font-mono text-xs break-all text-fd-muted-foreground">
        ~/.local/share/turno/browser/ <span className="font-sans">· treat that folder as credentials</span>
      </p>
    </figure>
  );
}
