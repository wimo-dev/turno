"use client";

import { useEffect, useRef, useState } from "react";
import { Orb } from "@/components/brand/orb";
import { AnimatedWordmark } from "@/components/brand/wordmark-motion";
import { HeroActions, HeroDemo, HeroEyebrow, HeroHook, HeroLead, HeroTitle } from "../parts";
import { type Engine, type Placement, startThreads } from "./engine";
import { ACCOUNTS, PALETTES } from "./layout";
import s from "./threads.module.css";

interface HeroProps {
  lang: "en" | "es";
}

/** The conversation the thread is. The same id as the conversation in the story below. */
const SESSION = "7f3c9a2e";

const SEND: Record<"en" | "es", string> = {
  en: `Send a message along conversation ${SESSION}`,
  es: `Enviar un mensaje por la conversación ${SESSION}`,
};

/**
 * The threads hero. Accounts are curtains of light in their identities' palettes, drawn in glyphs
 * and moved by the pointer like cloth; the conversation is one thread in the neutral ink that runs
 * through all of them and never changes. A press sends a message along it, from curtain to
 * curtain, the same in each. Over it, low and left: the orb and the wordmark as the header shows
 * them, at the size of the hero, then the page's copy.
 */
export default function Hero({ lang }: HeroProps) {
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const tools = useRef<HTMLDivElement>(null);
  const engine = useRef<Engine | null>(null);
  const labels = useRef<(HTMLSpanElement | null)[]>([]);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [revealed, setRevealed] = useState(0);
  const [failed, setFailed] = useState(false);
  const send = SEND[lang];

  useEffect(() => {
    const host = root.current;
    const surface = canvas.current;
    if (!host || !surface) return;
    const calm = [words.current, tools.current].filter((el): el is HTMLDivElement => Boolean(el));
    const started = startThreads(host, surface, calm, {
      placed: setPlacement,
      reveal: setRevealed,
      failed() {
        setFailed(true);
        setRevealed(0);
      },
    });
    if (!started) setFailed(true);
    engine.current = started;
    return () => {
      started?.destroy();
      engine.current = null;
    };
  }, []);

  // The names ride their hems once they exist; the engine moves them, React only places them.
  useEffect(() => {
    if (placement) engine.current?.attach(labels.current);
  }, [placement]);

  // Without WebGL2 the picture is a still drawing (Still); the copy and the controls stay the same.
  return (
    <div ref={root} className={s.root} data-lang={lang} data-failed={failed || undefined}>
      <canvas ref={canvas} className={s.canvas} aria-hidden />
      {failed ? <Still /> : null}
      {placement && !failed ? (
        <div className={s.labels} aria-hidden>
          {placement.curtains.map((curtain, i) => (
            <span
              key={curtain.account}
              ref={(el) => {
                labels.current[i] = el;
              }}
              className={s.label}
              data-on={revealed >= 2 + i || undefined}
              data-id={PALETTES[i]}
              style={{ left: curtain.x, top: curtain.y }}
            >
              {curtain.account}
            </span>
          ))}
        </div>
      ) : null}
      <div className={`t-wrap ${s.copy}`}>
        <div ref={words} className={s.words}>
          <p className={s.mark}>
            <Orb size={72} />
            <AnimatedWordmark className={s.wordmark} />
          </p>
          <HeroTitle lang={lang} className={s.title} />
          <HeroHook lang={lang} className={s.hook} />
          <HeroLead lang={lang} className={s.lead} />
        </div>
        <div ref={tools} className={s.tools}>
          <HeroDemo lang={lang} className={s.demo} />
          <HeroActions lang={lang} className={s.actions} />
        </div>
        <HeroEyebrow lang={lang} className={s.eyebrow} />
      </div>
      {/* After the copy in the tab order: the picture's one control comes after the page's own. */}
      {placement && !failed ? (
        <button
          type="button"
          className={s.session}
          data-on={revealed >= 1 || undefined}
          data-below={placement.session.below || undefined}
          style={{ left: placement.session.x, top: placement.session.y }}
          onClick={() => engine.current?.send()}
          aria-label={send}
          title={send}
        >
          <span aria-hidden className={s.node} />
          {SESSION}
        </button>
      ) : null}
    </div>
  );
}

/** The picture without WebGL2: three curtains of strokes, one in each account's palette, and the thread. */
function Still() {
  return (
    <div className={s.still} aria-hidden>
      {ACCOUNTS.map((account, i) => (
        <span key={account} className={s.stillCurtain} data-i={i} data-id={PALETTES[i]} />
      ))}
      <svg className={s.stillThread} viewBox="0 0 100 100" preserveAspectRatio="none">
        <path d="M0 10 C 30 13, 60 22, 100 50" fill="none" stroke="var(--ink)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}
