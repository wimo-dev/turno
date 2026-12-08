/**
 * A vault sign-in in three columns (docs/browser/vault): the OS secret store, the sign-in page
 * the tool fills, and what the agent gets back. Every word comes from that page.
 */
const col = "rounded-lg border bg-fd-background p-3";
const head = "text-sm font-semibold text-fd-foreground";
const note = "text-xs text-fd-muted-foreground";
const field = "mt-1 rounded-md border px-2 py-1 font-mono text-xs text-fd-foreground";

// Between two columns: points right side by side, down when the columns stack.
function Arrow({ word }: { word: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-0.5 py-1">
      <svg viewBox="0 0 24 12" aria-hidden className="h-3 w-6 rotate-90 text-fd-muted-foreground @2xl:rotate-0">
        <line x1="0" y1="6" x2="18" y2="6" stroke="currentColor" strokeWidth="1.4" />
        <path d="M 17 2 L 23 6 L 17 10 Z" fill="currentColor" />
      </svg>
      <span className={note}>{word}</span>
    </div>
  );
}

export function VaultSignIn() {
  return (
    <figure
      aria-label="A vault sign-in: the username, password and TOTP secret stay in the OS secret store; browser_login fills them into the sign-in page; the agent's page snapshot shows the password and the one-time code as [sensitive field], and the result says it submitted without the values"
      className="@container not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="grid gap-2 @2xl:grid-cols-[1fr_auto_1fr_auto_1fr]">
        <div className={col}>
          <div className={head}>OS secret store</div>
          <div className={note}>macOS Keychain · Linux Secret Service · DPAPI-encrypted files on Windows</div>
          <div className="mt-2 grid gap-1.5 text-xs">
            <div className="flex justify-between gap-2">
              <span className="text-fd-muted-foreground">username</span>
              <span className="font-mono text-fd-foreground">alice</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-fd-muted-foreground">password</span>
              <span aria-hidden className="font-mono text-fd-foreground">••••••••</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-fd-muted-foreground">TOTP secret</span>
              <span aria-hidden className="font-mono text-fd-foreground">••••••••</span>
            </div>
          </div>
        </div>

        <Arrow word="fills" />

        <div className={col} style={{ borderColor: "var(--tone-work)" }}>
          <div className={head}>sign-in page</div>
          <div className="font-mono text-xs break-all text-fd-muted-foreground">https://mail.example.com/login</div>
          <div className="mt-2 grid gap-1 text-xs">
            {[
              ["username", "alice"],
              ["password", "••••••••"],
              ["one-time code", "••••••"],
            ].map(([name, value]) => (
              <div key={name}>
                <span className="text-fd-muted-foreground">{name}</span>
                <div className={field} style={{ backgroundColor: "var(--tone-work-soft)" }}>
                  {name === "username" ? value : <span aria-hidden>{value}</span>}
                </div>
              </div>
            ))}
          </div>
          <div className={`mt-2 ${note}`}>Enter in the last field it filled</div>
        </div>

        <Arrow word="snapshot" />

        <div className={col} style={{ borderColor: "var(--tone-keep)" }}>
          <div className={head}>the agent</div>
          <div className="mt-1 font-mono text-xs text-fd-foreground">
            browser_login <span className="text-fd-muted-foreground">mail</span>
          </div>
          <div className="mt-2 grid gap-1 text-xs">
            {["password", "one-time code"].map((name) => (
              <div key={name}>
                <span className="text-fd-muted-foreground">{name}</span>
                <div className={field}>[sensitive field]</div>
              </div>
            ))}
          </div>
          <div className={`mt-2 ${note}`}>the result says so without the values</div>
        </div>
      </div>
    </figure>
  );
}
