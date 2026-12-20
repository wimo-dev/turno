import type { ReactNode } from "react";
import { localePath } from "@/lib/layout.shared";
import type { ProblemCopy, ProblemsCopy } from "./copy";
import { CHAPTERS, type ChapterId } from "./data";
import { ProblemTabs } from "./problem-tabs";
import s from "./problems.module.css";

/*
 * "Start from your problem": five cards, each a problem in the reader's words over a small
 * drawing, and the panel of the one picked: what turno browser does about it, a note, a link to
 * its docs page and the commands and tool calls that show it. The section keeps the canvas id
 * #moments.
 */

export function Problems({ copy: t, lang }: { copy: ProblemsCopy; lang: string }) {
  const cards = {} as Record<ChapterId, ReactNode>;
  const panels = {} as Record<ChapterId, ReactNode>;
  for (const id of CHAPTERS) {
    const item = t.items[id];
    cards[id] = (
      <>
        <CardDrawing id={id} pay={t.pay} />
        <span className={s.cardName}>{item.name}</span>
        <span className={s.cardProblem}>{item.problem}</span>
      </>
    );
    panels[id] = <Panel item={item} tool={t.tool} href={localePath(lang, item.link.path)} />;
  }
  return (
    <section id="moments" aria-labelledby="moments-title" className={s.section}>
      <div className={s.head}>
        <h2 id="moments-title" className={s.title} data-reveal="hd">
          {t.title.before}
          <em>{t.title.em}</em>
        </h2>
        <p className={s.lead}>{t.lead}</p>
      </div>
      <ProblemTabs label={t.label} cards={cards} panels={panels} />
    </section>
  );
}

function Panel({ item, tool, href }: { item: ProblemCopy; tool: string; href: string }) {
  return (
    <>
      <div className={s.text}>
        <span className={s.kicker}>{item.kicker}</span>
        <h3 className={s.panelTitle}>
          {item.title.before}
          <em>{item.title.em}</em>
          {item.title.after}
        </h3>
        <p className={s.body}>{item.body}</p>
        <p className={s.note}>{item.note}</p>
        <a href={href} className={s.link}>
          {item.link.text}
          <span aria-hidden="true"> →</span>
        </a>
      </div>
      <div className={s.term}>
        {item.rows.map((row, i) => (
          <div key={row.cmd ?? row.tool ?? row.err ?? row.out?.[0] ?? i} className={s.row}>
            {row.cmd ? (
              <code className={s.cmd}>
                <span className={s.prompt}>$ </span>
                {row.cmd}
              </code>
            ) : null}
            {row.tool ? (
              <code className={s.cmd}>
                <span className={s.tool}>{tool} </span>
                {row.tool}
              </code>
            ) : null}
            {row.out?.map((line) => (
              <code key={line} className={s.out}>
                {line}
              </code>
            ))}
            {row.err ? <code className={s.err}>{row.err}</code> : null}
            {row.note ? <span className={s.rowNote}>{row.note}</span> : null}
          </div>
        ))}
      </div>
    </>
  );
}

/** The small drawing on each card. */
function CardDrawing({ id, pay }: { id: ChapterId; pay: string }) {
  switch (id) {
    case "identities":
      return (
        <span aria-hidden="true" className={s.dStack}>
          <i data-id="school" />
          <i data-id="work" />
          <i data-id="personal" />
        </span>
      );
    case "vault":
      return (
        <span aria-hidden="true" className={s.dRow}>
          <span className={s.dSecret}>
            ••••••
            <svg width="12" height="14" viewBox="0 0 11 12" fill="none" stroke="var(--at)" strokeWidth="1.5">
              <rect x="1" y="5" width="9" height="6" rx="1.5" />
              <path d="M3 5V3.5a2.5 2.5 0 0 1 5 0V5" />
            </svg>
          </span>
        </span>
      );
    case "control":
      return (
        <span aria-hidden="true" className={`${s.dRow} ${s.dPayRow}`}>
          <span className={s.dPay}>{pay}</span>
        </span>
      );
    case "tabs":
      return (
        <span aria-hidden="true" className={s.dTabs}>
          <i data-k="on" />
          <i data-k="run" />
          <i data-k="run" />
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
      );
    case "replay":
      return (
        <span aria-hidden="true" className={s.dChecks}>
          {[84, 62, 100].map((w) => (
            <span key={w}>
              <i />
              <i style={{ width: w }} />
            </span>
          ))}
        </span>
      );
  }
}
