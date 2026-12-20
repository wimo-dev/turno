import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * Several agent sessions on one identity's Chrome, each holding its own tabs
 * (docs/browser/sharing). A session's color and line style (solid, dashed, dotted) mark its tabs,
 * so color alone never says which session holds a tab. The colors are stops of the identity's
 * own palette: the sessions all use the one identity.
 */
const SESSIONS = [s.s1, s.s2, s.s3];

// Which session holds each tab, left to right; a fixed strip, so the order never changes.
const HOLDERS = [0, 0, 1, 2, 2, 1];

function Lock() {
  return (
    <svg viewBox="0 0 10 12" width="12" height="14" aria-hidden="true">
      <path d="M 2.5 5 V 3.5 a 2.5 2.5 0 0 1 5 0 V 5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="1" y="5" width="8" height="6.5" rx="1.2" fill="currentColor" />
    </svg>
  );
}

export function SharedTabs() {
  return (
    <DiagramFrame
      title="Sessions that share a Chrome"
      description="Three agent sessions use one identity's Chrome at once through mcpd: each holds its own tabs, a call on another session's tab waits up to 10 seconds, then fails, and every session shares the same cookies, storage and signed-in accounts"
    >
      <div className={s.sessions}>
        {SESSIONS.map((session) => (
          <span key={session} className={`${s.session} ${session}`}>
            <i aria-hidden="true" />
            agent session
          </span>
        ))}
      </div>

      <div className={s.hub}>
        <div className={s.dn} aria-hidden="true" />
        <span className="tb-pill tb-pill-m">mcpd</span>
        <div className={s.dn} aria-hidden="true" />
      </div>

      <div className={`tb-win ${s.shared}`}>
        <div className={s.sharedHead}>
          <span className="tb-pill tb-pill-a tb-pill-m">school</span>
          <span className={s.t}>one identity&apos;s Chrome</span>
        </div>
        <div className={s.tabs} aria-hidden="true">
          {HOLDERS.map((holder, i) => (
            <span key={i} className={`${s.tab} ${SESSIONS[holder]}`}>
              <Lock />
            </span>
          ))}
        </div>
        <span className={s.n}>each in its own tabs · a call on another session&apos;s tab waits up to 10 seconds, then fails</span>
      </div>

      <p className={s.fn}>every session shares the identity&apos;s profile: the same cookies, storage and signed-in accounts</p>
    </DiagramFrame>
  );
}
