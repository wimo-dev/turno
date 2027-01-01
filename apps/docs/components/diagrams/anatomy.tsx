import type { CSSProperties } from "react";
import k from "./kit.module.css";
import { say, type Words } from "./parts";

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

/**
 * Text that a machine writes, each line beside what it says to the reader. `legend` names the two
 * states of a line when some are left out.
 */
export function Anatomy({ lines, legend }: { lines: SampleLine[]; legend?: { kept: string; out: string } }) {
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
                <Stretch key={j} piece={piece} out={legend?.out} />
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

/** What is left out of a kept line is struck, and between brackets with `out`, its word, for a screen reader. */
function Stretch({ piece, out }: { piece: Piece; out?: string }) {
  if (typeof piece === "string") return piece;
  if ("mark" in piece) return <mark>{piece.mark}</mark>;
  return (
    <del>
      {out ? <span className="tb-sr">{`(${out}: `}</span> : null}
      {piece.out}
      {out ? <span className="tb-sr">)</span> : null}
    </del>
  );
}
