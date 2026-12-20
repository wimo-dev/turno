import { Orb } from "@/components/brand/orb";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * One identity, one Chrome profile (docs/browser/identities): each identity has its own agent
 * session, its own Chrome and its own folder of cookies and settings. Every word comes from the
 * page. Each column is in an identity palette and carries the identity's name, so the color is
 * never the only sign of which is which.
 */
const IDENTITIES = [
  { id: "school", palette: "tb-pal-s" },
  { id: "<id>", palette: "tb-pal-p" },
];

export function IdentityProfiles() {
  return (
    <DiagramFrame
      title="One identity, one profile"
      description="Two browser identities, school and another one, each with its own agent sessions, its own Google Chrome and its own profile folder with cookies and settings, under ~/.local/share/turno/browser/"
    >
      <div className={s.ids}>
        {IDENTITIES.map(({ id, palette }) => (
          <div key={id} className={`${s.idcol} ${palette}`}>
            <div className={s.idhead}>
              <Orb size={30} cursor={false} />
              <span className="tb-pill tb-pill-a tb-pill-m">{id}</span>
            </div>
            <div className={s.bx}>
              <span className={s.t}>agent sessions</span>
            </div>
            <div className={s.dn} aria-hidden="true" />
            <div className={`${s.bx} ${s.ring} ${s.row}`}>
              <img className={s.logo} src="/browser/logos/chrome.png" alt="" width={28} height={28} aria-hidden="true" />
              <div>
                <span className={s.t}>Google Chrome</span>
                <span className={s.n}>headed · runtime lock</span>
              </div>
            </div>
            <div className={s.dn} aria-hidden="true" />
            <div className={`${s.bx} ${s.files} ${s.wrap}`}>
              <span className={s.ink}>identities/{id}</span>
              <span className={s.n}>profile · cookies</span>
              <span className={`${s.ink} ${s.gap}`}>identities/{id}.json</span>
              <span className={s.n}>settings</span>
            </div>
          </div>
        ))}
      </div>
      <p className={`${s.fn} ${s.mono} ${s.wrap}`}>
        <span className={s.ink}>~/.local/share/turno/browser/</span> · treat that folder as credentials
      </p>
    </DiagramFrame>
  );
}
