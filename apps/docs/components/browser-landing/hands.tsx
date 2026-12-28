import type { CSSProperties, ReactNode } from "react";
import { Orb } from "@/components/brand/orb";
import { localePath } from "@/lib/layout.shared";
import type { HandCopy, HandsCopy, SourceCopy } from "./copy";
import {
  IDENTITIES,
  KEY_GAPS,
  LEAN_ARTICLE,
  LEAN_CLICK,
  LEAN_CLICK_SHARE,
  LEAN_TOKENS,
  LEAN_TOKENS_SHARE,
  WORD_GAP,
} from "./data";
import { commandParts, withFlags } from "./flags";
import s from "./hands.module.css";
import { ArrowName } from "./live-names";

/*
 * "Give your agent hands": four panels after the pitch, each a drawing over its words, the
 * command that sets it and the page that says more. Input like a person's (a pointer on a curve
 * that overshoots and corrects, a line typed key by key), a place per identity (city, time zone,
 * language and browser, with one agent's arrow going from one to the next), the captcha checkbox
 * (and who answers the other kinds), and what the agent reads and waits (three pages in tokens,
 * the median click in ms). The drawings loop in CSS (hands.module.css) and the bars grow when
 * they scroll in (landing-motion.ts); with reduced motion each rests as the whole drawing.
 */

const number = (value: number) => value.toLocaleString("en-US");

/** When the first key of the "input" drawing goes in, in ms from the start of its round. */
const TYPE_FROM = 300;

/** The palette of each row of the "place" drawing, in the order of IDENTITIES. */
const PALETTES = ["tb-pal-w", "tb-pal-p", "tb-pal-c"];

/** The mark of each browser the "place" drawing names (the files and their owners: marks.tsx). */
const BROWSER_LOGO: Record<string, string> = { Chrome: "chrome.png", Brave: "brave.png", Edge: "edge.png" };

export function Hands({ copy: t, lang }: { copy: HandsCopy; lang: string }) {
  const href = (path: string) => (path.startsWith("#") ? path : localePath(lang, path));
  const source = (item: SourceCopy) => (
    <p key={item.path} className={s.source}>
      {item.text} · <a href={href(item.path)}>{item.link}</a>
    </p>
  );
  const panel = (id: string, h: HandCopy, drawing: ReactNode, sources: SourceCopy[] = []) => (
    <article className={s.card} aria-labelledby={`hands-${id}`}>
      {drawing}
      <div className={s.words}>
        <span className={s.kicker}>{h.kicker}</span>
        <h3 id={`hands-${id}`} className={s.name}>
          <span>{h.title.before} </span>
          <em>{h.title.em}</em>
        </h3>
        <p className={s.body}>{withFlags(h.body)}</p>
        {h.facts ? (
          <ul className={s.facts}>
            {h.facts.map(([value, what]) => (
              <li key={what}>
                <b>{value}</b>
                <span>{what}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {sources.map(source)}
      </div>
      <div className={s.foot}>
        {h.cmd ? (
          <p className={s.run}>
            {h.cmdLead ? <span className={s.cmdLead}>{h.cmdLead}</span> : null}
            <code className={s.cmd}>
              {commandParts(h.cmd).map((part) => (
                <span key={part}>{part} </span>
              ))}
            </code>
          </p>
        ) : null}
        <p className={s.links}>
          {[h.link, ...(h.more ? [h.more] : [])].map((link) => (
            <a key={link.path} href={href(link.path)} className={s.link}>
              {link.text}
              <span aria-hidden="true">{"\u00a0→"}</span>
            </a>
          ))}
        </p>
      </div>
    </article>
  );

  return (
    <section id="hands" aria-labelledby="hands-title" className={s.section}>
      <div className={s.head}>
        <h2 id="hands-title" className={s.title} data-reveal="hd">
          {t.title.before}
          <em>{t.title.em}</em>
          {t.title.after}
        </h2>
        <p className={s.lead} data-reveal="rv">
          {t.lead}
        </p>
      </div>
      <div className={s.bento} data-reveal="rvg">
        {panel("input", t.input, <InputDrawing h={t.input} />)}
        {panel("place", t.place, <PlaceDrawing h={t.place} />, [t.place.source])}
        {panel("captcha", t.captcha, <CaptchaDrawing h={t.captcha} />)}
        {panel("lean", t.lean, <LeanDrawing h={t.lean} />, t.lean.sources)}
      </div>
    </section>
  );
}

/** The agent's arrow with its short name, as the page shows it. */
function Arrow({ className }: { className: string }) {
  return (
    <span className={`${s.arrow} ${className}`}>
      <svg width="18" height="20" viewBox="0 0 20 22">
        <path
          d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z"
          fill="var(--a)"
          stroke="#fff"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
      </svg>
      <span className={s.arrowName}>
        <ArrowName />
      </span>
    </span>
  );
}

/** A pointer's curve to a button, past it and back, over a line typed key by key. */
function InputDrawing({ h }: { h: HandsCopy["input"] }) {
  const d = h.drawn;
  let at = TYPE_FROM;
  const keys = Array.from(d.typed).map((char, i, all) => {
    at += (KEY_GAPS[i % KEY_GAPS.length] ?? 80) + (i > 0 && all[i - 1] === " " ? WORD_GAP : 0);
    return { char, at, id: `${i}${char}` };
  });
  const first = keys[0]?.at ?? 0;
  const span = Math.max(1, at - first);
  // Each key's time (--key-at) and its place on the line of marks (--f, from 0 to 1).
  const timed = (key: { at: number }) =>
    ({ "--key-at": `${key.at}ms`, "--f": ((key.at - first) / span).toFixed(3) }) as CSSProperties;
  return (
    <div role="img" aria-label={h.figure} className={`${s.fig} ${s.input}`}>
      <div className={s.move}>
        <svg className={s.path} viewBox="0 0 360 150" preserveAspectRatio="none" fill="none">
          <path d="M24 118C84 18 176 8 240 52" />
        </svg>
        <i className={s.overshoot} />
        <i className={s.from} />
        <span className={s.target}>{d.target}</span>
        <span className={s.over}>{d.overshoot}</span>
        <Arrow className={s.moveArrow} />
      </div>
      <div className={s.type}>
        <span className={s.typeField}>
          <span className={s.fieldName}>{d.field}</span>
          <span className={s.field}>
            <span className={s.typed}>
              {keys.map((key) => (
                <span key={key.id} className={s.key} style={timed(key)}>
                  {key.char === " " ? "\u00a0" : key.char}
                </span>
              ))}
            </span>
            <span className={`tb-caret ${s.caret}`}>|</span>
          </span>
        </span>
        <span className={s.rhythm}>
          <span className={s.ticks}>
            {keys.map((key) => (
              <i key={key.id} className={s.tick} style={timed(key)} />
            ))}
          </span>
          <span className={s.tag}>{d.keys}</span>
        </span>
      </div>
    </div>
  );
}

/** Three identities, each in its place and its browser, and one arrow that visits them in turn. */
function PlaceDrawing({ h }: { h: HandsCopy["place"] }) {
  return (
    <div role="img" aria-label={h.figure} className={`${s.fig} ${s.place}`}>
      {h.drawn.map((row, i) => (
        <span key={row.zone} className={`${s.where} ${PALETTES[i] ?? ""}`} style={{ "--n": i } as CSSProperties}>
          <Orb size={22} className={s.whereOrb} />
          <span className={s.whereTop}>
            <b className={s.city}>{row.city}</b>
            <span className={s.whereId}>{IDENTITIES[i]}</span>
          </span>
          <span className={s.zone}>
            <span>{row.zone}</span>
            <span>{row.lang}</span>
          </span>
          <span className={s.browser}>
            <BrowserLogo name={row.browser} />
            {row.browser}
          </span>
        </span>
      ))}
      <Arrow className={s.placeArrow} />
    </div>
  );
}

function BrowserLogo({ name }: { name: string }) {
  const file = BROWSER_LOGO[name];
  return file ? <img src={`/browser/logos/${file}`} alt="" width={16} height={16} /> : null;
}

/** A captcha's checkbox with the arrow on it, and the three ways a captcha ends. */
function CaptchaDrawing({ h }: { h: HandsCopy["captcha"] }) {
  const d = h.drawn;
  return (
    <div role="img" aria-label={h.figure} className={`${s.fig} ${s.captcha}`}>
      <span className={s.widget}>
        <span className={s.checkbox}>
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none">
            <path d="M3.5 8.5l3 3 6-7" pathLength="1" />
          </svg>
        </span>
        <span className={s.widgetText}>{d.widget}</span>
        <span className={s.widgetMark}>
          <i />
          <i />
          <i />
        </span>
        <Arrow className={s.captchaArrow} />
      </span>
      <span className={s.routes}>
        {d.routes.map(([which, who], i) => (
          <span key={which} className={s.route} data-on={i === 0 ? "" : undefined}>
            <b>{which}</b>
            <span>{who}</span>
          </span>
        ))}
      </span>
    </div>
  );
}

/** Three pages in tokens, whole and as the agent gets them; a long article; the median click. */
function LeanDrawing({ h }: { h: HandsCopy["lean"] }) {
  const d = h.drawn;
  return (
    <div role="img" aria-label={h.figure} className={`${s.fig} ${s.lean}`} data-reveal="mc" data-viz="time">
      <span className={s.meter}>
        <span className={s.meterName}>{d.full}</span>
        <span className={s.track}>
          <i data-k="was" data-bar="" style={{ width: "100%" }} />
        </span>
        <span className={s.meterValue}>{number(LEAN_TOKENS[0])}</span>
      </span>
      <span className={s.meter} data-now="">
        <span className={s.meterName}>{d.got}</span>
        <span className={s.track}>
          <i data-k="now" data-bar="" style={{ width: LEAN_TOKENS_SHARE }} />
        </span>
        <span className={s.meterValue}>
          {number(LEAN_TOKENS[1])} {d.tokens}
        </span>
      </span>
      <span className={s.article}>
        <span>{d.article}</span>
        <b>{number(LEAN_ARTICLE[1])}</b>
        <span>
          {d.articleToc}, {d.articlePart}
        </span>
      </span>
      <span className={s.meter}>
        <span className={s.meterName}>
          {d.click} · {d.before}
        </span>
        <span className={s.track}>
          <i data-k="was" data-bar="" style={{ width: "100%" }} />
        </span>
        <span className={s.meterValue}>{LEAN_CLICK[0]} ms</span>
      </span>
      <span className={s.meter} data-now="">
        <span className={s.meterName}>
          {d.click} · {d.now}
        </span>
        <span className={s.track}>
          <i data-k="now" data-bar="" style={{ width: LEAN_CLICK_SHARE }} />
        </span>
        <span className={s.meterValue}>{LEAN_CLICK[1]} ms</span>
      </span>
    </div>
  );
}
