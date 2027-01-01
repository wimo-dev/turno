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

/** Whose turn it is as time goes by: one track, left to right, downward in a narrow column. */
export function TimeScale({ spans }: { spans: Span[] }) {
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
