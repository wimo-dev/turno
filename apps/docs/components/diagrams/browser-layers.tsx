/**
 * The layers of turno-browser as the home page of the browser docs names them: your agent, the
 * gateway when turno runs it, the MCP server, and the Chrome on your machine with one profile per
 * identity. Words from docs/browser/index only.
 */
const TONES = ["var(--tone-work)", "var(--tone-personal)", "var(--tone-third)"];

const note = "text-xs text-fd-muted-foreground";

function Down() {
  return (
    <svg viewBox="0 0 12 18" aria-hidden className="mx-auto h-4 w-3 text-fd-muted-foreground">
      <line x1="6" y1="0" x2="6" y2="12" stroke="currentColor" strokeWidth="1.3" />
      <path d="M 2 11 L 6 17 L 10 11 Z" fill="currentColor" />
    </svg>
  );
}

export function BrowserLayers() {
  return (
    <figure
      aria-label="The layers: a coding agent, with turno the gateway that runs one browser server for every session of every agent, turno-browser as the MCP server, and the Chrome installed on your machine, or Brave or Edge, with one persistent profile per identity"
      className="not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="rounded-lg border bg-fd-background px-3 py-2">
        <div className="text-sm font-semibold text-fd-foreground">your agent</div>
        <div className={note}>a coding agent</div>
      </div>
      <Down />
      <div className="rounded-lg border border-dashed px-3 py-2">
        <div className="text-sm font-medium text-fd-foreground">With turno, the gateway</div>
        <div className={note}>one browser server for every session of every agent</div>
      </div>
      <Down />
      <div className="rounded-lg px-3 py-2" style={{ backgroundColor: "var(--turno-4)" }}>
        <div className="font-mono text-sm font-semibold text-white">turno-browser</div>
        <div className="text-xs text-white/85">an MCP server · its own package and works without turno</div>
      </div>
      <Down />
      <div className="rounded-lg border bg-fd-background px-3 py-2">
        <div className="text-sm font-semibold text-fd-foreground">the Chrome installed on your machine</div>
        <div className={note}>or Brave or Edge</div>
        <div aria-hidden className="mt-2 flex flex-wrap gap-1.5">
          {TONES.map((tone) => (
            <span key={tone} className="h-6 w-14 rounded-md border" style={{ borderColor: tone, borderTopWidth: 3, backgroundColor: "var(--color-fd-card)" }} />
          ))}
        </div>
        <div className={`mt-1 ${note}`}>one persistent profile per identity</div>
      </div>
    </figure>
  );
}
