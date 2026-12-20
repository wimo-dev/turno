import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * Record, the saved flow, and a replay that checks each step's element (docs/browser/flows):
 * a step whose element is another one does not run, and the replay stops. Words from that page.
 * The replay's outcomes are --ok with a tick and --warn with a cross.
 */
const STEPS = ["type an email", "type a name", "click Sign in"];

export function FlowReplay() {
  return (
    <DiagramFrame
      title="Record, flow, replay"
      description="A flow is recorded with browser_record, saved with a locator and a fingerprint for each step, and replayed with browser_replay: each step's element must match its fingerprint; when its name is Delete account, not Sign in, the step does not run and the replay stops with a fresh snapshot"
    >
      <div className={s.flows}>
        <div className={`${s.bx} ${s.phase}`}>
          <span className={s.t}>record</span>
          <div className={`${s.kv} ${s.start} ${s.acct}`}>browser_record</div>
          <div className={`${s.kv} ${s.start}`}>action: &quot;start&quot;</div>
          <div className={s.rec}>
            <span className={s.dot} aria-hidden="true" />
            the actions
          </div>
          <div className={`${s.kv} ${s.start}`}>action: &quot;stop&quot;</div>
        </div>

        <div className={s.ar} aria-hidden="true" />

        <div className={`${s.bx} ${s.phase}`}>
          <span className={s.t}>flow</span>
          <span className={`${s.flag} ${s.wrap}`}>flows/&lt;id&gt;/</span>
          <ol className={s.steps}>
            {STEPS.map((step, i) => (
              <li key={step} className={s.stp}>
                <span className={s.num}>{i + 1}</span>
                <span className={s.what}>{step}</span>
                <span className={s.tag}>locator · fingerprint</span>
              </li>
            ))}
          </ol>
          <span className={s.n}>role, accessible name, label, nearest landmark, URL</span>
        </div>

        <div className={s.ar} aria-hidden="true" />

        <div className={`${s.bx} ${s.phase}`}>
          <span className={s.t}>replay</span>
          <span className={s.flag}>browser_replay</span>
          <ol className={s.steps}>
            {STEPS.map((step, i) => {
              const last = i === STEPS.length - 1;
              return (
                <li key={step} className={`${s.stp} ${last ? s.bad : s.ok}`}>
                  <span className={last ? s.no : s.yes} aria-hidden="true">
                    {last ? "✕" : "✓"}
                  </span>
                  <span className={s.num}>{i + 1}</span>
                  {last ? (
                    <span className={s.what}>
                      {step}
                      <span className={s.why}>its name is &quot;Delete account&quot;, not &quot;Sign in&quot;</span>
                      <span className={s.then}>the step does not run</span>
                    </span>
                  ) : (
                    <>
                      <span className={s.what}>{step}</span>
                      <span className={s.tag}>must match</span>
                    </>
                  )}
                </li>
              );
            })}
          </ol>
          <span className={s.n}>the replay stops · a fresh snapshot</span>
        </div>
      </div>
    </DiagramFrame>
  );
}
