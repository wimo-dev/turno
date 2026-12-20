import type { ReactNode } from "react";
import { localePath } from "@/lib/layout.shared";
import type { MeasureCopy, MeasuredCopy } from "./copy";
import {
  COUNT,
  MEMORY_BLOCKS,
  MEMORY_IN_USE,
  type MeasureId,
  RACE_SHARE,
  REPLAY_REFUSED,
  REPLAY_STEPS,
  REPLAY_UNREACHED,
  REPLAY_WRONG,
  SNAPSHOT_KEPT,
  SNAPSHOT_LINES,
  SNAPSHOT_WIDTHS,
} from "./data";
import { fill } from "./fill";
import s from "./measured.module.css";

/*
 * "Lighter on your machine. Lighter on your model.": four measurements, each with its date, the
 * docs page that says how it was taken, a drawing and the value counting down from the one
 * before (tb-cnt, with data-from). The drawings play when their card scrolls in
 * (data-reveal="mc" and data-viz, landing-motion.ts).
 */

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const number = (value: number) => value.toLocaleString("en-US");

export function Measured({ copy: t, lang }: { copy: MeasuredCopy; lang: string }) {
  const card = (id: MeasureId, m: MeasureCopy, drawing: ReactNode) => {
    const [from, to] = COUNT[id];
    return (
      <div className={s.card} data-reveal="mc" data-viz={id}>
        <div className={s.top}>
          <span className={s.kind}>{m.kind}</span>
          <span className={s.date}>
            {fill(t.measured, { date: m.date })} · <a href={localePath(lang, m.path)}>{m.how}</a>
          </span>
        </div>
        {drawing}
        <div className={s.value}>
          <span className={s.big}>
            <span className="tb-cnt" data-from={from} data-to={to}>
              {number(to)}
            </span>
          </span>
          <span className={s.unit}>{m.unit}</span>
          <span className={s.down}>{m.down}</span>
        </div>
        <p className={s.text}>{m.text}</p>
      </div>
    );
  };

  return (
    <section id="measured" aria-labelledby="measured-title" className={s.section}>
      <div className={s.head}>
        <h2 id="measured-title" className={s.title} data-reveal="hd">
          <span>{t.title.before}</span>
          <em>{t.title.em}</em>
        </h2>
        <p className={s.lead} data-reveal="rv">
          {t.lead}
        </p>
      </div>
      <div className={s.grid} data-reveal="rvg">
        {card("memory", t.memory, <Memory m={t.memory} />)}
        {card("tokens", t.tokens, <Snapshot m={t.tokens} />)}
        {card("time", t.time, <Race m={t.time} />)}
        {card("replay", t.replay, <Replays m={t.replay} />)}
      </div>
    </section>
  );
}

function Memory({ m }: { m: MeasuredCopy["memory"] }) {
  return (
    <div role="img" aria-label={m.figure} className={s.stack}>
      <span>{m.was}</span>
      <div className={s.cells}>
        {range(MEMORY_BLOCKS).map((i) => (
          <i key={i} className={s.cell} data-k="was" />
        ))}
      </div>
      <span className={s.now}>{m.now}</span>
      <div className={s.cells} data-drain="">
        {range(MEMORY_BLOCKS).map((i) => (
          <i key={i} className={s.cell} data-k={i < MEMORY_IN_USE ? "on" : i === MEMORY_IN_USE ? "part" : "off"} />
        ))}
      </div>
    </div>
  );
}

function Snapshot({ m }: { m: MeasureCopy }) {
  return (
    <div role="img" aria-label={m.figure} className={s.doc}>
      {range(SNAPSHOT_LINES).map((i) => (
        <i
          key={i}
          className={s.line}
          data-k={SNAPSHOT_KEPT.includes(i) ? "keep" : "drop"}
          style={{ width: `${SNAPSHOT_WIDTHS[i % SNAPSHOT_WIDTHS.length]}%` }}
        />
      ))}
    </div>
  );
}

function Race({ m }: { m: MeasuredCopy["time"] }) {
  return (
    <div role="img" aria-label={m.figure} className={s.race}>
      <span className={s.raceLabel}>
        <span>{m.was}</span>
        <span>{m.wasValue}</span>
      </span>
      <div className={s.track}>
        <i className={`${s.bar} ${s.barWas}`} data-bar="" style={{ width: "100%" }} />
      </div>
      <span className={`${s.raceLabel} ${s.now}`}>
        <span>{m.now}</span>
        <span>{m.nowValue}</span>
      </span>
      <div className={s.track}>
        <i className={`${s.bar} ${s.barNow}`} data-bar="" style={{ width: RACE_SHARE }} />
        <span className={s.gap} data-gap="" style={{ left: RACE_SHARE }}>
          {m.gap}
        </span>
      </div>
    </div>
  );
}

function Replays({ m }: { m: MeasuredCopy["replay"] }) {
  return (
    <div role="img" aria-label={m.figure} className={s.dots}>
      <span>{m.was}</span>
      <span className={s.now}>{m.now}</span>
      <div className={s.dotGrid}>
        {range(REPLAY_STEPS).map((i) => (
          <i key={i} className={s.dot} data-k={REPLAY_WRONG.includes(i) ? "bad" : "fine"} />
        ))}
      </div>
      <div className={s.dotGrid}>
        {range(REPLAY_STEPS).map((i) => (
          <i
            key={i}
            className={s.dot}
            data-k={REPLAY_REFUSED.includes(i) ? "refused" : REPLAY_UNREACHED.includes(i) ? "skip" : "fine"}
          />
        ))}
      </div>
      <span className={s.key}>
        <span className={s.keyItem}>
          <i className={s.dot} data-k="refused" />
          {m.refused}
        </span>
        <span className={s.keyItem}>
          <i className={s.dot} data-k="skip" />
          {m.unreached}
        </span>
      </span>
    </div>
  );
}
