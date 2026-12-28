import { localePath } from "@/lib/layout.shared";
import type { StepRow, WatchCopy } from "./copy";
import { AGENT_OF, IDENTITIES } from "./data";
import { fill } from "./fill";
import { AgentName, ArrowName, IdentityName } from "./live-names";
import s from "./watch.module.css";

/*
 * "Watch it work": three drawn mock-ups in the page's style (the live view, the side panel in the
 * agent's window, the review of teach mode), each with a text alternative, and the captions with
 * their docs links. The live view leans back until it is well in the window (data-scrub="tilt").
 */

export function Watch({ copy: t, lang }: { copy: WatchCopy; lang: string }) {
  const live = t.live;
  const identity = IDENTITIES[0];
  return (
    <section id="watch" aria-labelledby="watch-title" className={s.section}>
      <div className={s.head}>
        <h2 id="watch-title" className={s.title} data-reveal="hd">
          {t.title.before}
          <em>{t.title.em}</em>
          {t.title.after}
        </h2>
        <p className={s.lead} data-reveal="rv">
          {t.lead}
        </p>
      </div>

      <figure className={s.figure} data-scrub="tilt">
        <div role="img" aria-label={fill(live.figure, { identity, agent: AGENT_OF[identity] })} className={s.view}>
          <div className={s.liveBar}>
            <i className={s.miniOrb} />
            <span className={s.liveName}>{live.name}</span>
            <span className={`${s.pl} ${s.plId}`}>
              <IdentityName />
            </span>
            <span className={`${s.pl} ${s.plLine} ${s.wide}`}>
              <AgentName />
            </span>
            <Typing text={t.typing} />
            <span className={s.grow} />
            <span className={`${s.effects} ${s.wide}`}>
              {live.effects.map((effect, i) => (
                <span key={effect} className={i === 1 ? `${s.pl} ${s.plPicked}` : s.pl}>
                  {effect}
                </span>
              ))}
            </span>
            <span className={`${s.pl} ${s.plInk}`}>{t.pause}</span>
            <span className={`${s.pl} ${s.plLine}`}>{t.handBack}</span>
          </div>
          <div className={s.liveBody}>
            <div className={s.stage}>
              <div className={s.tab}>
                <div className={s.tabBar}>
                  <span className={s.lights}>
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className={s.url}>{live.url}</span>
                </div>
                <div className={s.form}>
                  <div className={s.formHead}>
                    <span className={s.formTitle}>{live.page}</span>
                    <span className={s.formSub}>{live.sub}</span>
                  </div>
                  <div className={s.fields}>
                    <span className={s.field}>
                      {live.project}
                      <span className={s.input}>{live.projectValue}</span>
                    </span>
                    <span className={`${s.field} ${s.fieldOn}`}>
                      <span className={s.fieldLabel}>
                        {live.hours}
                        <span className={s.action}>{live.typeInto}</span>
                      </span>
                      <span className={`${s.input} ${s.inputOn}`}>
                        ••<span className={`tb-caret ${s.caret}`}>|</span>
                      </span>
                      <span className={s.cursor}>
                        <i className={s.ping} />
                        <svg width="20" height="22" viewBox="0 0 20 22">
                          <path d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" fill="var(--a)" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
                        </svg>
                        <span className={s.cursorName}>
                          <ArrowName />
                        </span>
                      </span>
                    </span>
                    <span className={`${s.field} ${s.wide}`}>
                      {live.notes}
                      <span className={s.input} />
                    </span>
                  </div>
                  <div className={s.buttons}>
                    <span className={s.submit}>{live.submit}</span>
                    <span className={s.draft}>{live.draft}</span>
                  </div>
                </div>
              </div>
              <div className={s.legend}>
                {(["type", "click", "read", "nav"] as const).map((kind, i) => (
                  <span key={kind} className={s.lg} data-k={kind}>
                    {live.legend[i]}
                  </span>
                ))}
                <span>{live.legendNote}</span>
              </div>
            </div>
            <div className={s.panel}>
              <span className={s.small}>{t.now}</span>
              <Now step={live.nowStep} typed={live.typed} />
              <span className={`${s.small} ${s.count}`}>
                <span>{t.steps}</span>
                <span>{live.rows.length}</span>
              </span>
              <Steps rows={live.rows} />
            </div>
          </div>
          <div className={s.timeline}>
            <svg width="10" height="12" viewBox="0 0 10 12" fill="currentColor">
              <path d="M1 1v10l8-5-8-5Z" />
            </svg>
            <div className={s.tln} data-reveal="tln">
              <i style={{ flex: 2, background: "var(--a3)" }} />
              <i style={{ flex: 0.6, background: "var(--ok)" }} />
              <i style={{ flex: 2, background: "var(--a2)" }} />
              <i style={{ flex: 3, background: "var(--line)" }} />
              <i style={{ flex: 3, background: "var(--at)" }} />
              <i style={{ flex: 5, boxShadow: "inset 0 0 0 1px var(--line)" }} />
            </div>
            <span>{live.time}</span>
          </div>
        </div>
        <figcaption className={s.caption}>
          <strong>{live.caption.strong}</strong>
          {live.caption.text}
          <a href={localePath(lang, live.caption.path)}>{live.caption.link}</a>
        </figcaption>
      </figure>

      <div className={s.more} data-reveal="rvg">
        <div role="img" aria-label={t.side.figure} className={s.card}>
          <div className={s.cardHead}>
            <i className={s.miniOrb} />
            <span className={s.cardName}>{t.side.name}</span>
            <span className={s.grow} />
            <span className={`${s.pl} ${s.plLine} ${s.plSmall}`}>{t.side.liveView}</span>
          </div>
          <span className={s.start}>
            <Typing text={t.typing} />
          </span>
          <Now step={t.side.nowStep} typed={t.side.typed} label={t.now} />
          <div className={s.pair}>
            <span className={s.pairInk}>{t.pause}</span>
            <span className={s.pairLine}>{t.handBack}</span>
          </div>
          <span className={`${s.small} ${s.count} ${s.countSide}`}>
            <span>{t.steps}</span>
            <span>{t.side.rows.length}</span>
          </span>
          <Steps rows={t.side.rows} />
          <div className={s.waiting}>
            <span className={s.waitingTitle}>{t.side.waiting}</span>
            <span className={s.waitingNote}>{t.side.waitingNote}</span>
          </div>
        </div>

        <div role="img" aria-label={t.teach.figure} className={s.card}>
          <div className={s.cardHead}>
            <i className={s.miniOrb} />
            <span className={s.cardName}>{t.teach.name}</span>
          </div>
          <span className={`${s.pl} ${s.plId} ${s.start}`}>{t.teach.review}</span>
          <span className={s.teachNote}>{t.teach.note}</span>
          <div className={s.reviewSteps} data-reveal="stg">
            <div className={s.reviewStep}>
              <span className={s.sr} data-k="type">
                <i />
                {t.teach.username}
              </span>
              <span className={s.reviewTyped}>{t.teach.typed}</span>
              <span className={s.select}>
                {t.teach.keep}
                <svg width="9" height="6" viewBox="0 0 9 6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                  <path d="M1 1l3.5 3.5L8 1" />
                </svg>
              </span>
            </div>
            <div className={s.reviewStep}>
              <span className={s.sr} data-k="type">
                <i />
                {t.teach.password}
              </span>
              <span className={s.never}>{t.teach.never}</span>
            </div>
            <div className={s.reviewStep}>
              <span className={s.sr} data-k="click">
                <i />
                {t.teach.click}
              </span>
            </div>
          </div>
          <div className={`${s.pair} ${s.pairEnd}`}>
            <span className={s.pairInk}>{t.teach.save}</span>
            <span className={s.pairLine}>{t.teach.discard}</span>
          </div>
        </div>

        <div className={s.texts}>
          {t.texts.map((text) => (
            <div key={text.link} className={s.text}>
              <h3 className={s.textTitle}>
                {text.title.before}
                <em>{text.title.em}</em>
              </h3>
              <p className={s.textBody}>{text.body}</p>
              <a href={localePath(lang, text.path)} className={s.textLink}>
                {text.link}
                <span aria-hidden="true"> →</span>
              </a>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function Typing({ text }: { text: string }) {
  return (
    <span className={`${s.pl} ${s.plTyping}`}>
      <i className={s.live} />
      {text}
    </span>
  );
}

function Now({ step, typed, label }: { step: string; typed: string; label?: string }) {
  return (
    <div className={s.now}>
      {label ? <span className={s.nowLabel}>{label}</span> : null}
      <span className={s.nowStep}>{step}</span>
      <span className={s.nowTyped}>
        {typed} · <AgentName />
      </span>
    </div>
  );
}

function Steps({ rows }: { rows: StepRow[] }) {
  return (
    <div className={s.steps} data-reveal="stg">
      {rows.map((row, i) => (
        // Rows can repeat ("Read the page"), so their place is part of the key.
        <span key={`${i}-${row.text}`} className={s.sr} data-k={row.kind}>
          <i />
          {row.text}
          <b>{row.time}</b>
        </span>
      ))}
    </div>
  );
}
