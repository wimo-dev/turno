"use client";

import { type CSSProperties, type FocusEvent, useCallback, useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "@/components/brand/ease";
import { Orb } from "@/components/brand/orb";
import { AnimatedWordmark } from "@/components/brand/wordmark-motion";
import type { HeroCopy } from "./copy";
import {
  AGENT_OF,
  ARROW_OF,
  CURSOR_AT,
  IDENTITIES,
  MOMENTS,
  type MomentId,
  NOTCH_OF,
  type NotchKind,
  STEP_KINDS,
} from "./data";
import { fill } from "./fill";
import s from "./hero.module.css";
import { changeMoment, type HeroParts } from "./hero-motion";
import { Scene } from "./hero-scenes";
import { useLanding } from "./state";
import { useTabList } from "./tabs";
import { useCopy } from "./use-copy";

/*
 * The hero: the line, the wordmark, and a browser window in orbit that plays five moments of an
 * agent at work (signed in, the vault, the last click, tabs, replay), with the small windows of
 * the other moments around it, the agent's cursor, the notch that hangs from the top of the page
 * and says what the agent does, its steps and what it says. Under the window:
 * the moments as tabs, the identity dial (its palette colors the whole page), the install command
 * and the docs. The opening plays in CSS (hero.module.css); a change of moment is hero-motion.ts.
 * The moments move on by themselves every 3.9 s until the reader picks one, and wait while the
 * pointer or the focus is in the hero, while it is off screen and while the tab is hidden.
 */

const WAIT = 3900;

/** The small windows around the main one, in the order they come in. */
const SATELLITES: MomentId[] = ["signed", "vault", "click", "tabs", "replay"];

interface HeroProps {
  copy: HeroCopy;
  docsHref: string;
  /** The line of platforms and agents under the buttons, filled in. */
  platforms: string;
}

export function Hero({ copy: t, docsHref, platforms }: HeroProps) {
  const { identity, moment, taken, animate, pickMoment, pickIdentity, advance } = useLanding();
  const [shown, setShown] = useState<MomentId>(moment);
  const [copied, copy] = useCopy(1600);

  const stage = useRef<HTMLDivElement>(null);
  const win = useRef<HTMLDivElement>(null);
  const orb = useRef<HTMLSpanElement>(null);
  const ask = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const satellites = useRef(new Map<MomentId, HTMLElement>());

  const shownRef = useRef(shown);
  const introDone = useRef(false);
  const busy = useRef(false);
  const hold = useRef({ hover: false, focus: false, away: false });
  const timer = useRef(0);
  const takenRef = useRef(taken);
  const advanceRef = useRef(advance);
  useEffect(() => {
    takenRef.current = taken;
    advanceRef.current = advance;
  });

  /** Waits 3.9 s, then the next moment; keeps waiting while something holds the hero. */
  const queue = useCallback(() => {
    window.clearTimeout(timer.current);
    if (takenRef.current || prefersReducedMotion()) return;
    const tick = () => {
      if (takenRef.current) return;
      const h = hold.current;
      if (busy.current || h.hover || h.focus || h.away || document.visibilityState === "hidden") {
        timer.current = window.setTimeout(tick, WAIT);
        return;
      }
      advanceRef.current();
    };
    timer.current = window.setTimeout(tick, WAIT);
  }, []);

  // The opening: wait for the CSS animations of the stage to end before the moments move on.
  useEffect(() => {
    const el = stage.current;
    if (!el || prefersReducedMotion()) {
      introDone.current = true;
      return;
    }
    let alive = true;
    const opening = el.getAnimations({ subtree: true }).filter((a) => a.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY);
    void Promise.allSettled(opening.map((a) => a.finished)).then(() => {
      if (!alive) return;
      introDone.current = true;
      queue();
    });
    const io = new IntersectionObserver(([entry]) => {
      hold.current.away = !(entry?.isIntersecting ?? true);
    });
    io.observe(el);
    return () => {
      alive = false;
      io.disconnect();
      window.clearTimeout(timer.current);
    };
  }, [queue]);

  // A new moment: fly the window out and back, or switch in place (picked from the problems
  // below, during the opening, or with reduced motion).
  useEffect(() => {
    if (moment === shownRef.current) return;
    const target = moment;
    const swap = () => {
      shownRef.current = target;
      setShown(target);
    };
    const parts: HeroParts | null =
      stage.current && win.current
        ? {
            stage: stage.current,
            win: win.current,
            orb: orb.current,
            ask: ask.current,
            bubble: bubble.current,
            cursor: cursor.current,
            satellites: satellites.current,
          }
        : null;
    if (!animate || !introDone.current || !parts || prefersReducedMotion()) {
      swap();
      queue();
      return;
    }
    busy.current = true;
    window.clearTimeout(timer.current);
    const end = changeMoment(parts, shownRef.current, target, swap, () => {
      busy.current = false;
      queue();
    });
    return () => {
      busy.current = false;
      end();
    };
  }, [moment, animate, queue]);

  const copyInstall = () => copy(t.install.command);
  const copyNote = copied === "copied" ? t.install.copied : copied === "failed" ? t.install.failed : "";

  const onBlur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hold.current.focus = false;
  };

  const tabs = useTabList(MOMENTS, moment, pickMoment, true);
  const now = t.moments[shown];
  const agent = AGENT_OF[identity];
  const kinds = STEP_KINDS[shown];
  const [cx, cy] = CURSOR_AT[shown];
  const notch = NOTCH_OF[shown];

  return (
    <section
      id="hero"
      aria-label={t.label}
      className={s.hero}
      onPointerEnter={() => {
        hold.current.hover = true;
      }}
      onPointerLeave={() => {
        hold.current.hover = false;
      }}
      onFocus={() => {
        hold.current.focus = true;
      }}
      onBlur={onBlur}
    >
      <p className={`${s.tagline} ${s.hIn}`} style={{ "--i": 0 } as CSSProperties}>
        {t.tagline.before}
        <em>{t.tagline.em}</em>
      </p>

      <div className={s.top}>
        <h1 className={s.wm} data-scrub="wm">
          <AnimatedWordmark product="browser" flip={identity} />
        </h1>

        <div ref={stage} className={s.stage} data-hero-stage="">
          <div aria-hidden="true" className={s.halo} />
          <span ref={orb} aria-hidden="true" className={s.orb}>
            <Orb size="l" />
          </span>

          <div ref={ask} aria-hidden="true" className={`${s.glass} ${s.ask}`}>
            <span className={s.askWho}>{t.you}</span>
            <span className={s.askText}>{now.ask}</span>
            <span className={s.askSend}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M7 11.5v-9M3 6.2l4-4 4 4" />
              </svg>
            </span>
          </div>

          {SATELLITES.map((id, n) => (
            <div
              key={id}
              ref={(el) => {
                if (el) satellites.current.set(id, el);
                else satellites.current.delete(id);
              }}
              aria-hidden="true"
              className={s.sat}
              data-m={id}
              data-on={id === shown ? "" : undefined}
              style={{ "--n": n, "--fy": n % 2 ? "9px" : "-9px", "--fr": n % 2 ? "1.4deg" : "-1.4deg" } as CSSProperties}
            >
              <div className={s.sw}>
                <Satellite id={id} t={t.satellites} />
              </div>
            </div>
          ))}

          <div ref={win} className={s.win} {...tabs.panel(moment)} tabIndex={0}>
            <p className="tb-sr">
              {fill(t.window.figure, {
                identity,
                url: now.url,
                agent,
                say: now.say,
                notch: notchWords(notch, t.window.notch),
              })}
            </p>

            <div aria-hidden="true" className={s.tabbar}>
              <span className={s.lights}>
                <i />
                <i />
                <i />
              </span>
              <span className={s.tabOn}>
                <i className={s.favicon} />
                <span className={s.ellipsis}>{now.tab}</span>
                <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" className={s.close}>
                  <path d="M1.5 1.5l6 6M7.5 1.5l-6 6" />
                </svg>
              </span>
              {t.window.otherTabs.map((host) => (
                <span key={host} className={`${s.tabOff} ${s.wide}`}>
                  <i />
                  {host}
                </span>
              ))}
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" className={s.plus}>
                <path d="M6 1.5v9M1.5 6h9" />
              </svg>
              <span className={s.grow} />
              <span className={s.idChip}>
                <i />
                {identity}
              </span>
            </div>

            <div aria-hidden="true" className={s.urlbar}>
              <svg className={s.wide} width="46" height="14" viewBox="0 0 46 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6.5 2 2 7l4.5 5M2 7h9" />
                <path d="M39.5 2 44 7l-4.5 5M44 7h-9" opacity=".4" />
              </svg>
              <svg className={s.wide} width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 7a5 5 0 1 1-1.6-3.7M12 2v2.6H9.4" />
              </svg>
              <span className={s.url}>
                <svg width="11" height="12" viewBox="0 0 11 12" fill="none" stroke="currentColor" strokeWidth="1.4" className={s.lock}>
                  <rect x="1" y="5" width="9" height="6" rx="1.5" />
                  <path d="M3 5V3.5a2.5 2.5 0 0 1 5 0V5" />
                </svg>
                <span className={s.ellipsis}>{now.url}</span>
              </span>
            </div>

            <div aria-hidden="true" className={s.body}>
              <div className={s.pane}>
                <Scene moment={shown} scenes={t.scenes} identity={identity} />
                <Notch key={notch} kind={notch} t={t.window.notch} />
                {/* Never so far right that the window's edge cuts the arrow's name. */}
                <div ref={cursor} className={s.cursor} style={{ left: `min(${cx}, calc(100% - 84px))`, top: cy }}>
                  <i className={s.ping} />
                  <svg width="20" height="22" viewBox="0 0 20 22">
                    <path d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" fill="var(--a)" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                  <span className={s.cursorName}>{ARROW_OF[identity]}</span>
                </div>
              </div>

              <div className={`${s.steps} ${s.wide}`}>
                <div className={s.stepsHead}>
                  <i className={s.stepsMark} />
                  <span className={s.stepsTitle}>{t.window.steps}</span>
                  <span className={s.grow} />
                  <span className={s.pause}>
                    <svg width="7" height="8" viewBox="0 0 7 8" fill="currentColor">
                      <rect width="2.4" height="8" rx=".8" />
                      <rect x="4.6" width="2.4" height="8" rx="1" />
                    </svg>
                    {t.window.pause}
                  </span>
                </div>
                <div className={s.stepList}>
                  {now.steps.map(([tool, note], i) => (
                    <div key={tool} className={s.step} data-last={i === now.steps.length - 1 ? "" : undefined}>
                      <i data-k={kinds[i]} />
                      <span className={s.stepText}>
                        <span className={s.stepTool}>{tool}</span>
                        <span className={s.stepNote}>{note}</span>
                      </span>
                    </div>
                  ))}
                </div>
                <span className={s.stepsNote}>{t.window.stepsNote}</span>
              </div>
            </div>
          </div>

          <div ref={bubble} className={`${s.glass} ${s.bubble}`}>
            <Orb size="s" />
            <span aria-live={taken ? "polite" : "off"}>{now.say}</span>
          </div>
        </div>
      </div>

      <div className={`${s.glass} ${s.controls} ${s.hIn}`} style={{ "--i": 1 } as CSSProperties}>
        <div {...tabs.list} aria-label={t.momentsLabel} className={s.moments}>
          {MOMENTS.map((id) => (
            <button key={id} type="button" className={s.moment} {...tabs.tab(id)} onClick={() => pickMoment(id)}>
              {t.moments[id].label}
            </button>
          ))}
        </div>
        <span aria-hidden="true" className={`${s.divider} ${s.wide}`} />
        <div role="group" aria-label={t.identitiesLabel} className={s.identities}>
          {IDENTITIES.map((id) => (
            <button key={id} type="button" aria-pressed={id === identity} className={s.identity} onClick={() => pickIdentity(id)}>
              <i data-id={id} />
              {id}
            </button>
          ))}
        </div>
      </div>

      <div className={`${s.actions} ${s.hIn}`} style={{ "--i": 2 } as CSSProperties}>
        <button type="button" aria-label={t.install.label} className={s.install} onClick={copyInstall}>
          <span className={s.wide} aria-hidden="true">
            $
          </span>
          {t.install.command}
          <span className={s.copy}>{copyNote || t.install.copy}</span>
        </button>
        <span className="tb-sr" aria-live="polite">
          {copyNote}
        </span>
        <a href={docsHref} className={s.docs}>
          {t.docs}
        </a>
      </div>
      <p className={`${s.platforms} ${s.hIn}`} style={{ "--i": 3 } as CSSProperties}>
        {platforms}
      </p>
    </section>
  );
}

type NotchCopy = HeroCopy["window"]["notch"];

/** What the notch says in a moment, as one line of text. */
function notchWords(kind: NotchKind, t: NotchCopy): string {
  switch (kind) {
    case "read":
      return t.read;
    case "login":
      return t.login.join(" · ");
    case "turn":
      return t.turn;
    case "thinking":
      return t.thinking;
    case "done":
      return t.done.join(" · ");
  }
}

/**
 * The notch of the agent's presence, as the product draws it: a dark element that hangs from the
 * top edge of the page, with the identity's orb (a padlock during a sign-in, a sun orb when the
 * step is the person's, a check mark once a run has ended), what the agent does, and a rim in the
 * identity's colors.
 */
function Notch({ kind, t }: { kind: NotchKind; t: NotchCopy }) {
  const [main, rest]: [string, string?] =
    kind === "login" ? t.login : kind === "done" ? t.done : [notchWords(kind, t)];
  return (
    <span className={s.notch} data-k={kind}>
      <span className={s.notchRow}>
        {kind === "login" ? (
          <svg className={s.notchLock} viewBox="0 0 14 14" fill="none">
            <rect x="2.5" y="6" width="9" height="6.5" rx="1.6" fill="currentColor" />
            <path d="M4.5 6V4.4a2.5 2.5 0 0 1 5 0V6" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        ) : kind === "done" ? (
          <svg className={s.notchCheck} viewBox="0 0 16 16" fill="none">
            <path d="M3.5 8.5l3 3 6-7" stroke="currentColor" />
          </svg>
        ) : (
          <i className={s.notchOrb} />
        )}
        <b>{main}</b>
        {rest ? <em className={kind === "login" ? s.wide : undefined}>{rest}</em> : null}
        {kind === "read" ? (
          <span className={s.notchBars}>
            <i />
            <i />
            <i />
          </span>
        ) : null}
        {kind === "thinking" ? (
          <span className={s.notchDots}>
            <i />
            <i />
            <i />
          </span>
        ) : null}
      </span>
      <i className={s.notchRim} />
    </span>
  );
}

/** The drawing inside each small window. */
function Satellite({ id, t }: { id: MomentId; t: HeroCopy["satellites"] }) {
  const bar = (label: string) => (
    <div className={s.sb}>
      <i />
      <i />
      <i />
      <b>{label}</b>
    </div>
  );
  switch (id) {
    case "signed":
      return (
        <>
          {bar(t.signed)}
          <div className={s.satProfile}>
            <i className={s.satAvatar} />
            <span className={s.satLines}>
              <i className={s.ln} style={{ width: "80%" }} />
              <i className={s.ln} style={{ width: "52%" }} />
            </span>
          </div>
          <div className={s.satText}>
            <i className={s.ln} style={{ width: "100%" }} />
            <i className={s.ln} style={{ width: "100%" }} />
            <i className={s.ln} style={{ width: "64%" }} />
          </div>
        </>
      );
    case "vault":
      return (
        <>
          {bar(t.vault)}
          <div className={s.satGrid7}>
            <i className={s.fd} />
            <i className={`${s.fd} ${s.fdOn}`} />
            <span className={s.satVault}>
              {t.vaultNote}
              <i />
            </span>
          </div>
        </>
      );
    case "click":
      return (
        <>
          {bar(t.click)}
          <div className={s.satGrid7}>
            <span className={s.satRow}>
              <i className={s.ln} style={{ width: "46%" }} />
              <i className={s.ln} style={{ width: "20%" }} />
            </span>
            <span className={s.satRow}>
              <i className={s.ln} style={{ width: "34%" }} />
              <i className={s.ln} style={{ width: "20%" }} />
            </span>
            <span className={s.satPay}>
              <i />
              <span>{t.clickNote}</span>
            </span>
          </div>
        </>
      );
    case "tabs":
      return (
        <>
          {bar(t.tabs)}
          <div className={s.satTabs}>
            <i className={`${s.tb1} ${s.tb1On}`} />
            <i className={`${s.tb1} ${s.tb1Ok}`} />
            <i className={`${s.tb1} ${s.tb1Ok}`} />
            <i className={s.tb1} />
            <i className={s.tb1} />
            <i className={s.tb1} />
            <i className={s.tb1} />
            <i className={s.tb1} />
          </div>
        </>
      );
    case "replay":
      return (
        <>
          {bar(t.replay)}
          <div className={s.satChecks}>
            {["70%", "52%", "62%", "44%"].map((w) => (
              <span key={w} className={s.ck}>
                <i />
                <i className={s.ln} style={{ width: w }} />
              </span>
            ))}
          </div>
        </>
      );
  }
}
