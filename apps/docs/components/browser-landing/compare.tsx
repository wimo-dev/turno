import { BROWSER_AGENTS } from "@/lib/browser-agents";
import { localePath } from "@/lib/layout.shared";
import type { CompareCopy } from "./copy";
import { fill } from "./fill";
import { Mark } from "./marks";
import s from "./compare.module.css";

/*
 * "The layer above the driver": the three steps of a call, the layered drawing (your agents,
 * turno browser and its parts, the driver, the browsers) with a pulse that travels down it
 * (data-reveal="lay", landing-motion.ts), then the table next to eight tools and its note. The
 * table scrolls inside its own box on narrow screens.
 */

/** The icons of the parts of turno browser, in the order of copy.compare.parts (16 px, stroked). */
const PART_ICONS = [
  <>
    <circle cx="8" cy="5.5" r="2.6" />
    <path d="M2.8 13.5c.6-2.6 2.7-3.9 5.2-3.9s4.6 1.3 5.2 3.9" />
  </>,
  <>
    <circle cx="5" cy="11" r="2.6" />
    <path d="M7 9l6-6M11 5l2 2M9.3 6.7l1.6 1.6" />
  </>,
  <>
    <circle cx="8" cy="8" r="6" />
    <path d="M6.4 5.6v4.8M9.6 5.6v4.8" />
  </>,
  <path d="M6 6l2.6 7.4 1.4-3 3-1.4L6 6ZM6 2.2v1.6M2.2 6h1.6M3.3 3.3l1.1 1.1" />,
  <path d="M8 1.8 13 3.6v4.1c0 3-2 5.2-5 6.5-3-1.3-5-3.5-5-6.5V3.6L8 1.8ZM5.8 8l1.6 1.6 2.9-3" />,
  <>
    <rect x="1.8" y="4.6" width="12.4" height="9" rx="1.8" />
    <path d="M1.8 7.6h12.4M4.6 2.4h6.8" />
  </>,
  <>
    <rect x="1.8" y="1.8" width="8.6" height="8.6" rx="1.8" />
    <rect x="5.6" y="5.6" width="8.6" height="8.6" rx="1.8" />
  </>,
  <path d="M13.2 8a5.2 5.2 0 1 1-1.7-3.9M13.2 2.6v3h-3M7 6.2v3.6l3-1.8-3-1.8Z" />,
  <>
    <path d="M1.6 8S4 3.6 8 3.6 14.4 8 14.4 8 12 12.4 8 12.4 1.6 8 1.6 8Z" />
    <circle cx="8" cy="8" r="2" />
  </>,
  <path d="M2.4 5.4 8 2.4l5.6 3v5.2L8 13.6l-5.6-3V5.4ZM2.6 5.5 8 8.4l5.4-2.9M8 8.4v5" />,
];

const BROWSERS = ["Chrome", "Brave", "Edge"];

/** The first column header names the scrolling table. */
const HEAD_ID = "compare-table";

export function Compare({ copy: t, lang }: { copy: CompareCopy; lang: string }) {
  return (
    <section id="compare" aria-labelledby="compare-title" className={s.section}>
      {/* #layers is where links to the page's earlier section on the layers still land. */}
      <div id="layers" className={s.top}>
        <div className={s.words}>
          <h2 id="compare-title" className={s.title} data-reveal="hd">
            <span>{t.title.before}</span>
            <em>{t.title.em}</em>
          </h2>
          <p className={s.lead} data-reveal="rv">
            {t.lead}
          </p>
          <ol className={s.way} data-reveal="rvg">
            {t.way.map((step, i) => (
              <li key={step.lead}>
                <i className={i === 1 ? s.dotOn : s.dot} />
                <span>
                  <b>{step.lead}</b>{" "}
                  <span className={s.muted}>
                    {step.before}
                    {step.code ? <code>{step.code}</code> : null}
                    {step.after}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </div>

        <div role="img" aria-label={fill(t.figure, { agents: BROWSER_AGENTS.join(", ") })} className={s.lay} data-reveal="lay">
          <i className={s.spine} />
          <i className={s.pulse} data-pulse="" />
          <div className={s.slab} data-slab="">
            <span className={s.slabName}>{t.agents}</span>
            <div className={s.marks}>
              {BROWSER_AGENTS.map((name) => (
                <Mark key={name} name={name} />
              ))}
            </div>
          </div>
          <Hop text={t.hops[0]} />
          <div className={`${s.slab} ${s.core}`} data-slab="">
            <span className={s.coreName}>
              <i className={s.coreMark}>
                <i />
              </i>
              {t.core}
            </span>
            <div className={s.parts}>
              {t.parts.map((part, i) => (
                <span key={part} className={s.part} data-blip="">
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                    {PART_ICONS[i]}
                  </svg>
                  {part}
                </span>
              ))}
            </div>
          </div>
          <Hop text={t.hops[1]} />
          <div className={`${s.slab} ${s.driver}`} data-slab="">
            <span className={s.slabName}>{t.driver}</span>
            <Mark name="Playwright" row />
          </div>
          <Hop text={t.hops[2]} />
          <div className={s.slab} data-slab="">
            <span className={s.slabName}>{t.browser}</span>
            <div className={`${s.marks} ${s.browsers}`}>
              {BROWSERS.map((name) => (
                <Mark key={name} name={name} />
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* A region that scrolls sideways is focusable, so a keyboard can scroll it. */}
      <div className={s.scroller} role="region" aria-labelledby={HEAD_ID} tabIndex={0}>
        <table className={s.table}>
          <thead>
            <tr>
              {t.head.map((head, i) => (
                <th key={head} id={i === 0 ? HEAD_ID : undefined} scope="col">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.rows.map((row, i) => (
              <tr key={row.name} className={i === 0 ? s.own : undefined}>
                <th scope="row">
                  <span className={s.name}>
                    {i === 0 ? (
                      <i aria-hidden="true" className={s.ownMark} />
                    ) : (
                      <i aria-hidden="true" className={s.initial}>
                        {row.name.charAt(0).toUpperCase()}
                      </i>
                    )}
                    {row.name}
                  </span>
                </th>
                {row.cells.map((cell, j) => (
                  <td key={t.head[j + 1]}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={s.note}>
        {t.note.before}
        <a href={localePath(lang, t.notePath)}>{t.note.link}</a>
        {t.note.after}
      </p>
    </section>
  );
}

function Hop({ text }: { text: string }) {
  return (
    <span aria-hidden="true" className={s.hop} data-hop="">
      <span>{text}</span>
    </span>
  );
}
