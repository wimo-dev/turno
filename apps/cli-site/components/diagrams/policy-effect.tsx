/**
 * What the example policy of docs/browser/policy does to the identity "shop": a tab may open its
 * allowed domains and is taken back from any other host, and five features do not exist for it.
 * Every word comes from that page.
 */
const ALLOWED = ["example.com", "*.example.com", "accounts.example-idp.com"];

const OFF: { feature: string; why: string }[] = [
  { feature: "captcha", why: "disabled" },
  { feature: "act", why: "disabled" },
  { feature: "evaluate", why: "disabled" },
  { feature: "run_code", why: "any policy" },
  { feature: "network", why: "allowedDomains" },
];

const col = "rounded-lg border bg-fd-background p-3";
const head = "font-mono text-sm font-semibold text-fd-foreground";
const note = "text-xs text-fd-muted-foreground";

export function PolicyEffect() {
  return (
    <figure
      aria-label="The example policy of the identity shop: a tab opens https://example.com/cart, an allowed domain; a navigation to accounts.other.example is blocked and the tab is taken back to its last allowed page; captcha, act and evaluate are disabled, any policy turns run_code off and allowedDomains turns network off"
      className="@container not-prose my-6 rounded-xl border bg-fd-card p-4"
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="rounded-full px-2.5 py-0.5 font-mono text-xs font-semibold" style={{ backgroundColor: "var(--tone-work-soft)", color: "var(--tone-work)" }}>
          shop
        </span>
        <span className="font-mono text-xs text-fd-muted-foreground">policy</span>
      </div>
      <div className="grid gap-3 @xl:grid-cols-[1.3fr_1fr]">
        <div className={col}>
          <div className={head}>allowedDomains</div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {ALLOWED.map((d) => (
              <span key={d} className="rounded-md border px-1.5 py-0.5 font-mono text-xs break-all text-fd-foreground" style={{ backgroundColor: "var(--tone-keep-soft)" }}>
                {d}
              </span>
            ))}
          </div>

          <div className="mt-3 grid gap-2">
            <div className="rounded-md border px-2 py-1.5" style={{ borderColor: "var(--tone-personal)" }}>
              <div className="flex items-baseline gap-1.5 font-mono text-xs break-all text-fd-foreground">
                <span aria-hidden className="font-bold" style={{ color: "var(--tone-personal)" }}>
                  ✓
                </span>
                https://example.com/cart
              </div>
            </div>
            <div className="rounded-md border px-2 py-1.5" style={{ borderColor: "var(--tone-third)", backgroundColor: "var(--tone-third-soft)" }}>
              <div className="flex items-baseline gap-1.5 font-mono text-xs break-all text-fd-foreground">
                <span aria-hidden className="font-bold" style={{ color: "var(--tone-third)" }}>
                  ✕
                </span>
                accounts.other.example
              </div>
              <div className={`mt-0.5 ${note}`}>blocked by the policy · the tab is taken back to its last allowed page</div>
            </div>
          </div>
        </div>

        <div className={col}>
          <div className={head}>disabled</div>
          <div className={note}>features that do not exist for the identity</div>
          <ul className="mt-2 grid gap-1.5">
            {OFF.map(({ feature, why }) => (
              <li key={feature} className="flex items-baseline justify-between gap-2 text-xs">
                <span className="font-mono text-fd-muted-foreground line-through">{feature}</span>
                {/* "any policy" is a phrase of the page; the other two are keys of the policy. */}
                <span className={`text-right text-fd-muted-foreground ${why === "any policy" ? "" : "font-mono"}`}>{why}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </figure>
  );
}
