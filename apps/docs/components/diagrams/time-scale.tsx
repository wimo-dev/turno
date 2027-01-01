import type { CSSProperties } from "react";
import k from "./kit.module.css";
import { say, type Tone, Who, type Words } from "./parts";

/** A stretch of time that belongs to someone. */
export interface Span {
  tone: Tone;
  /** How long it is drawn, on the one scale of the figure. */
  lasts: number;
  /** What starts it, over its first moment. */
  starts?: Words;
  name: Words;
  detail?: Words;
  /** The length, in words, when it is a fact: it is drawn large, inside the span. */
  length?: string;
}

/** A browser of a server, or what closes one before the next. */
export type Run = { opens: Words; detail?: Words } | { closes: Words };

/** The life of a server: what it keeps from its start to its end, over the browsers it opens. */
export interface Life {
  starts: Words;
  /** What it is, and its name as a machine writes it. */
  keeps: { name: Words; value: string };
  runs: Run[];
}

/** A stretch of a bar, as long as it is drawn. Without a tone it is a neutral one. */
export interface Stretch {
  lasts: number;
  tone?: Tone;
  says: Words;
}

/** A bar too short for words of its own: its length goes after it. */
export interface Measure {
  measures: number;
  reads: string;
  tone?: Tone;
}

/** One bar on the scale, or that many pages when it is pages that are counted. `name` tells it from the others of its lane. */
export type Bar = { name?: Words } & ({ stretches: Stretch[] } | { pages: number; tone?: Tone } | Measure);

/** What lasts, with a bar for each case. */
export interface Lane {
  name: Words;
  detail?: Words;
  bars: Bar[];
}

/** The one scale of the lanes: how long it is, and the words under some of its points, when the bars do not say enough. */
export interface Scale {
  lasts: number;
  marks?: { at: number; says: string }[];
}

/**
 * How long things last. With `spans`, whose turn it is as time goes by: one track, left to right,
 * downward in a narrow column. With `lives`, what each server keeps while its browsers come and
 * go, one life after the other, and `between` is what ends one and starts the next. With `lanes`,
 * bars under one another on one scale, each with its length in words.
 */
export function TimeScale(props: { spans: Span[] } | { lives: Life[]; between: Words } | { lanes: Lane[]; scale: Scale }) {
  if ("lanes" in props) return <Lanes lanes={props.lanes} scale={props.scale} />;
  return "lives" in props ? <Lives lives={props.lives} between={props.between} /> : <Spans spans={props.spans} />;
}

function Spans({ spans }: { spans: Span[] }) {
  const columns = spans.map((span) => `minmax(0, ${span.lasts}fr)`).join(" ");
  return (
    <ol role="list" className={k.time} style={{ "--spans": columns } as CSSProperties}>
      {spans.map((span, i) => (
        // The spans of a figure never change order, so the index is a stable key.
        <li key={i} className={k.span} data-tone={span.tone} data-measured={span.length ? "" : undefined} style={{ "--lasts": span.lasts } as CSSProperties}>
          {span.starts ? <span className={k.starts}>{say(span.starts)}</span> : null}
          <span className={k.stretch}>{span.length ? <b>{span.length}</b> : <Who tone={span.tone} size={34} />}</span>
          <span className={k.words}>
            <span className={k.does}>{say(span.name)}</span>
            {span.detail ? <span className={k.detail}>{say(span.detail)}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Lanes({ lanes, scale }: { lanes: Lane[]; scale: Scale }) {
  const part = (lasts: number) => `${(lasts / scale.lasts) * 100}%`;
  const named = lanes.some((lane) => lane.bars.some((bar) => bar.name));
  return (
    <div className={named ? `${k.scaled} ${k.named}` : k.scaled}>
      <ul role="list" className={k.scaledLanes}>
        {lanes.map((lane, i) => (
          // The lanes of a figure never change order, so the index is a stable key.
          <li key={i} className={k.scaledLane}>
            <span className={k.words}>
              <span className={k.does}>{say(lane.name)}</span>
              {lane.detail ? <span className={k.detail}>{say(lane.detail)}</span> : null}
            </span>
            <ul role="list" className={k.bars}>
              {lane.bars.map((bar, j) => (
                <li key={j} className={k.barRow}>
                  {bar.name ? <span className={k.detail}>{say(bar.name)}</span> : null}
                  {"pages" in bar ? (
                    <span className={k.pages} data-tone={bar.tone}>
                      <b>{bar.pages}</b>
                      <span className={k.stack} aria-hidden="true">
                        {Array.from({ length: bar.pages }, (_, n) => (
                          <i key={n} />
                        ))}
                      </span>
                    </span>
                  ) : "measures" in bar ? (
                    <span className={k.measure} data-tone={bar.tone} style={{ "--part": bar.measures / scale.lasts } as CSSProperties}>
                      <i aria-hidden="true" />
                      <b>{bar.reads}</b>
                    </span>
                  ) : (
                    <ol role="list" className={k.extent}>
                      {bar.stretches.map((stretch, n) => (
                        <li key={n} className={k.length} data-tone={stretch.tone} style={{ width: part(stretch.lasts) }}>
                          {say(stretch.says)}
                        </li>
                      ))}
                    </ol>
                  )}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {/* The bars say their lengths in words: the scale is for the eye. */}
      {scale.marks ? (
        <div className={k.scale} aria-hidden="true">
          {scale.marks.map((mark) => (
            <span
              key={mark.at}
              style={{ left: part(mark.at) }}
              data-end={mark.at === 0 ? "start" : mark.at === scale.lasts ? "end" : undefined}
            >
              {mark.says}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Lives({ lives, between }: { lives: Life[]; between: Words }) {
  return (
    <ol role="list" className={k.lives}>
      {lives.map((life, i) => (
        // The lives of a figure never change order, so the index is a stable key.
        <li key={i} className={k.lasting}>
          {i > 0 ? <span className={k.between}>{say(between)}</span> : null}
          <div className={k.life}>
            <span className={k.does}>{say(life.starts)}</span>
            <div className={k.stays}>
              <span>
                {say(life.keeps.name)} <b translate="no">{life.keeps.value}</b>
              </span>
            </div>
            <ol role="list" className={k.runs} style={{ "--runs": life.runs.map((run) => ("opens" in run ? "minmax(0, 1fr)" : "104px")).join(" ") } as CSSProperties}>
              {life.runs.map((run, j) =>
                "opens" in run ? (
                  <li key={j} className={k.run}>
                    <span className={k.miniBar} aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className={k.does}>{say(run.opens)}</span>
                    {run.detail ? <span className={k.detail}>{say(run.detail)}</span> : null}
                  </li>
                ) : (
                  <li key={j} className={k.closes}>
                    {say(run.closes)}
                  </li>
                ),
              )}
            </ol>
          </div>
        </li>
      ))}
    </ol>
  );
}
