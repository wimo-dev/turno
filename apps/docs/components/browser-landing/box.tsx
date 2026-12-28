import type { ReactNode } from "react";
import { localePath } from "@/lib/layout.shared";
import s from "./box.module.css";
import type { BoxCopy, BoxGroup } from "./copy";
import { withFlags } from "./flags";
import { ArrowName } from "./live-names";
import { Mark } from "./marks";

/*
 * "Everything else in the box": five cards on a 12 column grid, each a drawing, a name, what it
 * holds and a command. The drawings are decoration (the list under each says the same) and play
 * when they scroll in (data-reveal="toast|batch|eng|term|ship", landing-motion.ts).
 */

const ENGINES = ["Chrome", "Brave", "Edge", "Lightpanda", "Camoufox"];

export function Box({ copy: t, lang }: { copy: BoxCopy; lang: string }) {
  const d = t.drawn;
  return (
    <section id="box" aria-labelledby="box-title" className={s.section}>
      {/* #included, #opt-in and the #box-<group> headings are where links to the page's earlier box still land. */}
      <div id="included" className={s.head}>
        <h2 id="box-title" className={s.title} data-reveal="hd">
          <span>{t.title.before}</span>
          <em>{t.title.em}</em>
        </h2>
        <p className={s.lead} data-reveal="rv">
          {t.lead.before}
          <code>{t.lead.code}</code>
          {t.lead.after}
        </p>
      </div>

      <div id="opt-in" className={s.bento} data-reveal="rvg">
        <Card group={t.steer} span={7} anchor="box-see">
          <div aria-hidden="true" className={`${s.pic} ${s.picTwo}`}>
            <div className={s.page}>
              <div className={s.pageBody}>
                <i className={s.ln} style={{ width: "46%", height: 9 }} />
                <i className={s.ln} style={{ width: "88%" }} />
                <i className={s.ln} style={{ width: "74%" }} />
                <span className={s.target}>{d.timesheet}</span>
              </div>
              <span className={s.cursor}>
                <i className={s.ping} />
                <svg width="18" height="20" viewBox="0 0 20 22">
                  <path d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" fill="var(--a)" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
                </svg>
                <span className={s.cursorName}>
                  <ArrowName />
                </span>
              </span>
            </div>
            <div className={s.side}>
              <div className={s.toast} data-reveal="toast">
                <i className={s.toastMark} />
                <span>
                  <b>{d.toastTitle}</b>
                  <span className={s.muted}>{d.toast}</span>
                </span>
              </div>
              <div className={s.pills}>
                <span className={s.pillOn}>{d.pause}</span>
                <span className={s.pill}>{d.handBack}</span>
              </div>
            </div>
          </div>
        </Card>

        <Card group={t.read} span={5} anchor="box-tokens">
          <div aria-hidden="true" className={`${s.pic} ${s.picBatch}`}>
            <div className={s.batch} data-reveal="batch">
              {Array.from({ length: 20 }, (_, i) => (
                <i key={i} />
              ))}
            </div>
            <svg width="14" height="22" viewBox="0 0 14 22" fill="none" stroke="var(--muted)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M7 1.5v18M2 14.5l5 5 5-5" />
            </svg>
            <span className={s.one} data-one="">
              {d.batch}
              <span>{d.oneCall}</span>
            </span>
          </div>
        </Card>

        <Card group={t.browser} span={5} anchor="box-browser">
          <div aria-hidden="true" className={`${s.pic} ${s.picEngines}`}>
            <div className={s.engines} data-reveal="eng">
              {ENGINES.map((name, i) => (
                <Mark key={name} name={name} on={i === 0} />
              ))}
            </div>
            <div className={s.chips}>
              {d.network.map((chip) => (
                <span key={chip}>{chip}</span>
              ))}
            </div>
          </div>
        </Card>

        <Card group={t.accounts} span={7} anchor="box-accounts">
          <div aria-hidden="true" className={`${s.pic} ${s.picCookies}`}>
            <div className={s.cookies}>
              <div className={s.cookieHead}>
                <span>{d.cookies}</span>
                <span>{d.cookieSite}</span>
              </div>
              {d.cookieRows.map((row) => (
                <div key={row.name} className={s.cookie}>
                  <span>{row.name}</span>
                  <span className={row.masked ? s.masked : s.muted}>{row.value}</span>
                </div>
              ))}
            </div>
          </div>
        </Card>

        <div className={`${s.card} ${s.wide}`} style={{ gridColumn: "span 12" }}>
          <div aria-hidden="true" className={s.term} data-reveal="term">
            <span className={s.lights}>
              <i />
              <i />
              <i />
            </span>
            {d.term.map((line, i) => (
              <span key={line} className={s.tl} data-tl="">
                <span className={s.prompt}>$ </span>
                {line}
                {i === d.term.length - 1 ? <span className={`tb-caret ${s.caret}`}>|</span> : null}
              </span>
            ))}
          </div>
          <div className={s.moveText}>
            <div aria-hidden="true" className={s.ship} data-reveal="ship">
              <span className={s.host}>{d.ship.from}</span>
              <span className={s.lane} data-lane="">
                <span className={s.pkg} data-pkg="">
                  {d.ship.file}
                </span>
              </span>
              <span className={s.host}>{d.ship.to}</span>
            </div>
            <Words group={t.move} anchor="box-move" />
          </div>
        </div>
      </div>

      <p className={s.foot} data-reveal="rv">
        {t.foot.before}
        <a href={localePath(lang, t.footPath)}>{t.foot.link}</a>
        {t.foot.after}
      </p>
    </section>
  );
}

function Card({ group, span, anchor, children }: { group: BoxGroup; span: 5 | 7; anchor: string; children: ReactNode }) {
  return (
    <div className={s.card} style={{ gridColumn: `span ${span}` }}>
      {children}
      <Words group={group} anchor={anchor} />
      {group.cmd ? <code className={s.cmd}>{group.cmd}</code> : null}
    </div>
  );
}

function Words({ group, anchor }: { group: BoxGroup; anchor: string }) {
  return (
    <>
      <h3 id={anchor} className={s.name}>
        {group.title}
      </h3>
      <ul className={s.items}>
        {group.items.map((item) => (
          <li key={item}>{withFlags(item)}</li>
        ))}
      </ul>
    </>
  );
}
