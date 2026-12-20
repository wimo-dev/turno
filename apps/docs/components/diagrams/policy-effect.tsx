import { Orb } from "@/components/brand/orb";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * What the example policy of docs/browser/policy does to the identity "shop": a tab may open its
 * allowed domains and is taken back from any other host, and five features do not exist for it.
 * Every word comes from that page. The figure is in an identity palette (the drawing is about
 * one identity); the two outcomes are --ok with a tick and --warn with a cross.
 */
const ALLOWED = ["example.com", "*.example.com", "accounts.example-idp.com"];

const OFF: { feature: string; why: string }[] = [
  { feature: "captcha", why: "disabled" },
  { feature: "act", why: "disabled" },
  { feature: "evaluate", why: "disabled" },
  { feature: "run_code", why: "any policy" },
  { feature: "network", why: "allowedDomains" },
];

export function PolicyEffect() {
  return (
    <DiagramFrame
      title="What a policy does"
      palette="tb-pal-w"
      description="The example policy of the identity shop: a tab opens https://example.com/cart, an allowed domain; a navigation to accounts.other.example is blocked and the tab is taken back to its last allowed page; captcha, act and evaluate are disabled, any policy turns run_code off and allowedDomains turns network off"
    >
      <div className={s.polhead}>
        <Orb size={22} />
        <span className="tb-pill tb-pill-a tb-pill-m">shop</span>
        <span className={s.t}>policy</span>
      </div>
      <div className={s.policy}>
        <div className={`${s.bx} ${s.stack}`}>
          <span className={s.key}>allowedDomains</span>
          <div className={s.pills}>
            {ALLOWED.map((domain) => (
              <span key={domain} className="tb-pill tb-pill-ok tb-pill-m">
                {domain}
              </span>
            ))}
          </div>
          <div className={s.go}>
            <span className={s.yes} aria-hidden="true">
              ✓
            </span>
            https://example.com/cart
          </div>
          <div className={s.stop}>
            <div>
              <span className={s.no} aria-hidden="true">
                ✕
              </span>
              accounts.other.example
            </div>
            <span className={s.n}>blocked by the policy · the tab is taken back to its last allowed page</span>
          </div>
        </div>

        <div className={`${s.bx} ${s.stack} ${s.tight}`}>
          <span className={s.key}>disabled</span>
          <span className={s.n}>features that do not exist for the identity</span>
          <ul className={s.offs}>
            {OFF.map(({ feature, why }) => (
              <li key={feature} className={s.off}>
                <span>{feature}</span>
                {/* "any policy" is a phrase of the page; the other two are keys of the policy. */}
                <span className={why === "any policy" ? s.phrase : undefined}>{why}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </DiagramFrame>
  );
}
