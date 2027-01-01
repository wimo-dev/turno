import type { CSSProperties } from "react";
import k from "./kit.module.css";
import { Outcome, say, type Words } from "./parts";

/** A stretch of a line: as it stands, left out of the result, or a mark that takes a value's place. */
export type Piece = string | { out: string } | { mark: string };

/** A line a machine writes, and what it says to the reader. */
export interface SampleLine {
  /** How many levels in it stands. */
  level?: number;
  line: Piece[];
  /** The whole line is left out of the result. */
  out?: boolean;
  name?: Words;
  detail?: Words;
}

/** A field of the page in the picture. */
export interface PictureField {
  label: string;
  /** What the field shows. Without it, the field is covered with a dark box. */
  shows?: string;
}

/** A screenshot of a page: its fields, and a line of its text with a value in it. */
export interface Picture {
  /** The name at the top of the page. */
  page: string;
  fields: PictureField[];
  text: string;
  value: string;
}

/** What a part of the picture shows, with a tick or a cross. */
export interface PicturePart {
  how: "done" | "stops";
  name: Words;
  detail: Words;
}

/**
 * A real thing with its parts pointed out. With `lines`, text that a machine writes, each line
 * beside what it says; `legend` names the two states of a line when some are left out. With
 * `picture`, a screenshot of a page: the first part of `parts` stands beside its fields and the
 * second beside its text.
 */
export function Anatomy(
  props: { lines: SampleLine[]; legend?: { kept: string; out: string } } | { picture: Picture; parts: [PicturePart, PicturePart] },
) {
  return "picture" in props ? <Shot picture={props.picture} parts={props.parts} /> : <Lines lines={props.lines} legend={props.legend} />;
}

function Lines({ lines, legend }: { lines: SampleLine[]; legend?: { kept: string; out: string } }) {
  return (
    <div className={legend ? `${k.sample} ${k.sifted}` : k.sample}>
      {legend ? (
        <div className={k.legend} aria-hidden="true">
          <span className={k.isKept}>{legend.kept}</span>
          <span className={k.isOut}>{legend.out}</span>
        </div>
      ) : null}
      <ol role="list" className={k.lines}>
        {lines.map((line, i) => (
          // The lines of a sample never change order, so the index is a stable key.
          <li key={i} className={line.out ? `${k.line} ${k.lineOut}` : k.line} style={line.level ? ({ "--level": line.level } as CSSProperties) : undefined}>
            {legend ? <span className="tb-sr">{`${line.out ? legend.out : legend.kept}: `}</span> : null}
            <span className={k.written} translate="no">
              {line.line.map((piece, j) => (
                <Stretch key={j} piece={piece} />
              ))}
            </span>
            {line.name ? (
              <span className={k.words}>
                <span className={line.detail ? k.does : k.detail}>{say(line.name)}</span>
                {line.detail ? <span className={k.detail}>{say(line.detail)}</span> : null}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Stretch({ piece }: { piece: Piece }) {
  if (typeof piece === "string") return piece;
  return "out" in piece ? <del>{piece.out}</del> : <mark>{piece.mark}</mark>;
}

function Shot({ picture, parts }: { picture: Picture; parts: [PicturePart, PicturePart] }) {
  return (
    <div className={k.shot}>
      <div className={k.picture}>
        <div className={k.form}>
          <span className={k.page} translate="no">
            {picture.page}
          </span>
          {picture.fields.map((field) => (
            <span key={field.label} className={k.field}>
              <span>{field.label}</span>
              {field.shows ? <span className={k.shows}>{field.shows}</span> : <span className={k.cover} aria-hidden="true" />}
            </span>
          ))}
        </div>
        <p className={k.prose}>
          {picture.text} <mark>{picture.value}</mark>
        </p>
      </div>
      <ul role="list" className={k.parts}>
        {parts.map((part, i) => (
          // The parts of a picture never change order, so the index is a stable key.
          <li key={i} className={k.words}>
            <Outcome how={part.how}>{say(part.name)}</Outcome>
            <span className={k.detail}>{say(part.detail)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
