"use client";

import { useEffect } from "react";
import type { PictureProps } from "../../landing/chapters/section";
import { usePhase } from "../../landing/chapters/stage";
import { browserCopy, CMD, SITE } from "../copy";
import { AgentCursor, Field, PersonPointer, Shot, Window } from "./parts";
import s from "./pictures.module.css";

/*
 * Show it once, run it again. The identity's window on the timesheet page, and the flow's steps
 * as the side panel lists them. Step 0: the agent's session is written down one step at a time.
 * Step 1: teach mode writes down what the person does: the sign-in is one `browser_login` step
 * with no password in it, and what they typed is a parameter. Step 2: a replay runs each step
 * once its element matches the recorded one. Step 3: the button of the last step is another
 * one, so the replay stops there and nothing is clicked.
 */

/** The phases of each step and how many beats each holds: one phase per step of the flow, then the result. */
const BEATS: Record<number, number[]> = {
  0: [3, 3, 3, 3, 1],
  1: [3, 3, 3, 3, 1],
  2: [3, 3, 3, 3, 1],
  3: [3, 3, 3, 4, 1],
};

/** The elements of the timesheet page, in the order the flow's steps act on them (the sign-in has none). */
type Spot = "link" | "hours" | "submit";
const ELEMENTS: (Spot | undefined)[] = [undefined, "link", "hours", "submit"];

/** The flow's step that types: what was typed is kept as a parameter. */
const TYPED = 2;

export default function ReplayPicture({ lang, chosen, run, drawn, armed, reduced, say }: PictureProps) {
  const copy = browserCopy(lang);
  const t = copy.pictures.replay;
  const rows = copy.chapters.replay.commands;
  const row = rows[chosen] ?? rows[0]!;
  const beats = BEATS[chosen] ?? BEATS[0]!;
  const phase = usePhase(`${chosen}-${run}`, beats, run > 0, reduced);
  const p = run > 0 ? phase : 0;
  const last = p === beats.length - 1;

  /* The line under the picture: the teach command is cut short, where the whole line does not fit. */
  const cmd = chosen === 1 ? CMD.teachShort : row.run;
  const result = run > 0 && last ? t.results[chosen] : undefined;
  useEffect(() => {
    if (run > 0) say({ prompt: row.prompt, cmd, result });
  }, [run, row.prompt, cmd, result, say]);

  /* Writing down (steps 0 and 1) shows one more step per phase; a replay (2 and 3) checks one per phase. */
  const count = t.steps.length;
  const writing = chosen < 2;
  const current = writing ? Math.min(p, count - 1) : last ? -1 : p;
  const changed = chosen === 3 && last;
  const by = chosen === 1 ? "you" : "agent";
  const on = changed ? undefined : ELEMENTS[current];

  /* Each step's mark during a replay: the same element, another one, or not checked yet. */
  const mark = (index: number): "same" | "changed" | "none" => {
    if (writing) return "none";
    if (chosen === 3 && index === count - 1) return changed ? "changed" : "none";
    return index < p || (last && chosen === 2) ? "same" : "none";
  };

  /* Who acts on the element on screen: the agent while recorded, you while taught, turno's check in a replay. */
  const ring = (element: Spot) => {
    if (element === "submit" && changed) return "changed";
    if (element !== on) return undefined;
    return chosen === 1 ? "you" : "agent";
  };
  const actor = (element: Spot) => {
    if (element !== on) return null;
    if (chosen === 0) return <AgentCursor at="on" />;
    if (chosen === 1) return <PersonPointer label={copy.pictures.identities.you} />;
    return null;
  };

  return (
    <Shot drawn={drawn} armed={armed}>
      <div className={s.vault}>
        <div className={s.vaultLeft}>
          <Window win="open" url={`${SITE}/timesheet`}>
            <div className={`${s.page} ${s.pageForm}`}>
              <span className={s.signed} data-off={p < 1 || undefined}>
                <span aria-hidden>✓</span> {copy.pictures.identities.signedIn}
              </span>
              <span className={s.target} data-fit data-ring={ring("link")}>
                <span className={s.link}>Timesheet</span>
                {actor("link")}
              </span>
              <span className={s.form}>
                <span className={s.target} data-ring={ring("hours")}>
                  <Field name="Hours" />
                  {actor("hours")}
                </span>
                <span className={s.target} data-fit data-ring={ring("submit")}>
                  {/* The changed page: the same place, another button. */}
                  <span className={s.button}>{chosen === 3 ? "Delete timesheet" : "Submit"}</span>
                  {actor("submit")}
                </span>
              </span>
            </div>
          </Window>
        </div>

        <div className={`${s.box} ${s.flow}`}>
          <span className={s.boxLabel}>{t.flow}</span>
          <span className={s.flowTag} data-by={chosen === 0 ? undefined : "you"}>
            {chosen === 0 ? t.recorded : t.taught}
          </span>
          {t.steps.map((step, index) => {
            const said = mark(index);
            const now = index === current ? by : undefined;
            return (
              <span key={step} className={s.flowStep} data-off={(writing && index > p) || undefined} data-now={now}>
                <span>{index + 1}</span>
                <span>
                  {step}
                  {index === TYPED ? <span className={s.param}>{t.param}</span> : null}
                </span>
                {writing ? null : (
                  <span className={s.flowMark} data-mark={said}>
                    <span aria-hidden>{said === "changed" ? "✕" : "✓"}</span> {said === "changed" ? t.changed : t.same}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      </div>
    </Shot>
  );
}
