"use client";

import { type ReactNode, useEffect } from "react";
import type { PictureProps } from "../../landing/chapters/section";
import { usePhase } from "../../landing/chapters/stage";
import { browserCopy, SITE } from "../copy";
import { AgentCursor, Field, Lines, PersonPointer, Shot, Window } from "./parts";
import s from "./pictures.module.css";

/*
 * A person in the loop. The agent's own Chrome window, with the side panel docked at its right:
 * the step it runs now on a card, the ones before it under the card. Step 0: the agent works and
 * each step joins the panel. Step 1: `browser_request_human` puts a banner with the instruction
 * and a Done button on the page, and the card turns to the person; what they type shows only as
 * dots. Step 2: a click that would pay is not made: the agent stops beside the button and the
 * card says the click is yours. Step 3: the person takes the controls and the agent waits.
 */

/** The phases of each step and how many beats each holds. */
const BEATS: Record<number, number[]> = {
  0: [4, 4, 4, 1],
  1: [4, 4, 1],
  2: [4, 4, 1],
  3: [4, 4, 1],
};

const DOTS = "••••••••";

/** What the side panel's card says: the agent's step in blue, or what waits for you in amber. */
interface Card {
  text: string;
  sub?: string;
  you?: boolean;
}

export default function ControlPicture({ lang, chosen, run, drawn, armed, reduced, say }: PictureProps) {
  const copy = browserCopy(lang);
  const t = copy.pictures.control;
  const rows = copy.chapters.control.commands;
  const row = rows[chosen] ?? rows[0]!;
  const beats = BEATS[chosen] ?? BEATS[0]!;
  const phase = usePhase(`${chosen}-${run}`, beats, run > 0, reduced);
  const p = run > 0 ? phase : 0;
  const last = p === beats.length - 1;

  /* The line under the picture: what came of the step once it has played. */
  const result = run > 0 && last ? t.results[chosen] : undefined;
  useEffect(() => {
    if (run > 0) say({ prompt: row.prompt, cmd: row.run, result });
  }, [run, row.prompt, row.run, result, say]);

  /* What each step draws: the page, who acts on it, and the panel's card over the steps before it. */
  const steps = t.steps;
  let url = `${SITE}/fees`;
  let page: ReactNode;
  let card: Card;
  let before: string[];
  let yours = false;

  if (chosen === 1) {
    // The person's step: the banner, then the dots of what they typed, then Done.
    url = `${SITE}/login`;
    yours = true;
    card = { text: t.instruction, you: true };
    before = steps.slice(0, 2);
    page = (
      <>
        <span className={s.banner}>
          <span>{t.instruction}</span>
          <span className={s.target} data-fit data-ring={p >= 2 ? "you" : undefined}>
            <span className={s.button} data-pressed={p >= 2 || undefined}>
              {t.done}
            </span>
            {p >= 2 ? <PersonPointer label={t.you} /> : null}
          </span>
        </span>
        <span className={s.form}>
          <span className={s.target} data-ring={p === 1 ? "you" : undefined}>
            <Field name={copy.pictures.vault.password} value={p >= 1 ? DOTS : undefined} />
            {p === 1 ? <PersonPointer label={t.you} /> : null}
          </span>
          <span className={s.button}>{copy.pictures.vault.signIn}</span>
        </span>
      </>
    );
  } else if (chosen === 2) {
    // The last click: the agent reaches the button and stops beside it.
    url = `${SITE}/payment`;
    yours = p >= 1;
    card = yours ? { text: t.yours, sub: t.pay, you: true } : { text: steps[2]! };
    before = yours ? steps : steps.slice(0, 2);
    page = (
      <>
        <span className={s.target}>
          <Lines />
          {yours ? null : <AgentCursor at="on" />}
        </span>
        <span className={s.payRow}>
          <span className={s.target} data-fit data-ring={yours ? "you" : undefined}>
            <span className={s.button}>{t.pay}</span>
          </span>
          {yours ? <AgentCursor at="beside" /> : null}
        </span>
        {yours ? <span className={s.mine}>{t.yours}</span> : null}
      </>
    );
  } else if (chosen === 3) {
    // The controls in your hands: your pointer picks, the agent waits where it was.
    yours = p >= 1;
    card = yours ? { text: t.controls, you: true } : { text: steps[2]! };
    before = yours ? steps : steps.slice(0, 2);
    page = <Fees agent="next" quiet={yours} picked={yours ? 0 : 1} person={yours ? t.you : undefined} />;
  } else {
    // The agent at work: one more step in the panel per phase.
    const now = Math.min(p, steps.length - 1);
    card = { text: steps[now]! };
    before = steps.slice(0, now);
    page = <Fees agent={now === 0 ? "lines" : now === 1 ? "term" : "next"} picked={now >= 1 ? 1 : undefined} />;
  }

  return (
    <Shot drawn={drawn} armed={armed}>
      <div className={s.top}>
        <span className={s.actors}>
          <span className={s.actor} data-on={yours || undefined}>
            {copy.pictures.identities.you}
          </span>
          <span className={s.actor} data-on={!yours || undefined}>
            {copy.pictures.identities.agent}
          </span>
        </span>
      </div>

      <Window win="open" url={url}>
        <div className={s.dock}>
          <div className={`${s.page} ${s.dockPage}`}>{page}</div>
          <div className={s.side}>
            <span className={s.sideHead}>{t.panel}</span>
            <span className={s.nowCard} data-you={card.you || undefined}>
              <span className={s.nowHead}>
                <span>{t.now}</span>
                {card.you ? <span>{t.you}</span> : null}
              </span>
              <span>{card.text}</span>
              {card.sub ? <span className={s.quiet}>{card.sub}</span> : null}
            </span>
            {/* Newest first, as the panel lists them. */}
            {[...before].reverse().map((step) => (
              <span key={step} className={s.sideStep}>
                <i aria-hidden />
                {step}
              </span>
            ))}
          </div>
        </div>
      </Window>
    </Shot>
  );
}

/** The fees page: text, a choice of two terms, and a button that goes on. */
function Fees({ agent, quiet, picked, person }: { agent: "lines" | "term" | "next"; quiet?: boolean; picked?: number; person?: string }) {
  // The element the agent acts on is ringed; a waiting agent rings nothing.
  const ring = (here: boolean) => (here && !quiet ? "agent" : undefined);
  return (
    <>
      <span className={s.target}>
        <Lines />
        {agent === "lines" ? <AgentCursor at="on" quiet={quiet} /> : null}
      </span>
      <span className={s.form}>
        {[0, 1].map((index) => {
          // Your pointer picks the first term.
          const yours = index === 0 ? person : undefined;
          return (
            <span key={index} className={s.target} data-ring={yours ? "you" : ring(agent === "term" && index === 1)}>
              <span className={s.option} data-on={picked === index || undefined}>
                <i />
                <b style={{ width: index === 0 ? "52%" : "38%" }} />
              </span>
              {agent === "term" && index === 1 ? <AgentCursor at="on" quiet={quiet} /> : null}
              {yours ? <PersonPointer label={yours} /> : null}
            </span>
          );
        })}
        <span className={s.target} data-fit data-ring={ring(agent === "next")}>
          <span className={s.button}>
            <i className={s.blank} />
          </span>
          {agent === "next" ? <AgentCursor at="on" quiet={quiet} /> : null}
        </span>
      </span>
    </>
  );
}
