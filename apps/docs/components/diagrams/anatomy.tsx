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

/** A browser window: its address, how that went, and what the page in it loads. */
export interface Visit {
  address: string;
  result: { how: "done" | "stops"; says: Words };
  detail?: Words;
  loads?: { name: Words; items: { what: Words; detail?: Words }[] };
}

/**
 * A real thing with its parts told apart. With `lines`, text that a machine writes, each line
 * beside what it says to the reader; `legend` names the two states of a line when some are left
 * out. With `visits`, browser windows: what goes for the address, and what goes for the page.
 */
export function Anatomy(props: { lines: SampleLine[]; legend?: { kept: string; out: string } } | { visits: Visit[] }) {
  return "visits" in props ? <Visits visits={props.visits} /> : <Lines lines={props.lines} legend={props.legend} />;
}

function Visits({ visits }: { visits: Visit[] }) {
  return (
    <ul role="list" className={k.visits}>
      {visits.map((visit) => (
        <li key={visit.address} className={k.visit}>
          <div className={k.addressBar}>
            <span className={k.miniBar} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className={k.address} translate="no">
              {visit.address}
            </span>
          </div>
          <div className={k.words}>
            <Outcome how={visit.result.how}>{say(visit.result.says)}</Outcome>
            {visit.detail ? <span className={k.detail}>{say(visit.detail)}</span> : null}
          </div>
          {visit.loads ? (
            <div className={k.loads}>
              <span className={k.does}>{say(visit.loads.name)}</span>
              <ul role="list" className={k.loaded}>
                {visit.loads.items.map((item, i) => (
                  // The items of a figure never change order, so the index is a stable key.
                  <li key={i} className={k.words}>
                    <span className={k.does}>{say(item.what)}</span>
                    {item.detail ? <span className={k.detail}>{say(item.detail)}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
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
