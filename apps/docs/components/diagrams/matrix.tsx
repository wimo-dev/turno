import k from "./kit.module.css";
import { say, type Tone, Who, type Words } from "./parts";

/** One thing, and where it leads: to whom, and what they do. */
export interface MatrixRow {
  name: Words;
  detail?: Words;
  /** The mark of where it leads: the agent, the person, either of them, a stop or a wait. */
  mark: Tone | "either" | "stops" | "waits";
  who: Words;
  does: Words;
  /** What it goes through, under what they do. */
  through?: Words;
}

/**
 * Which thing leads to which, as a table: a row for each thing, with where it leads in the second
 * column. The mark repeats what the words of its cell say. It is a table by its roles and not by
 * its tags: in a narrow column each row folds, and the page's own look for tables stays out of it.
 */
export function Matrix({ label, columns, rows }: { label: string; columns: [Words, Words]; rows: MatrixRow[] }) {
  return (
    <div role="table" aria-label={label} className={k.matrix}>
      <div role="rowgroup">
        <div role="row" className={k.columns}>
          {columns.map((column, i) => (
            <span key={i} role="columnheader">
              {say(column)}
            </span>
          ))}
        </div>
      </div>
      <div role="rowgroup" className={k.entries}>
        {rows.map((row, i) => (
          // The rows of a figure never change order, so the index is a stable key.
          <div key={i} role="row" className={k.entry} data-mark={row.mark}>
            <div role="rowheader" className={k.words}>
              <span className={k.does}>{say(row.name)}</span>
              {row.detail ? <span className={k.detail}>{say(row.detail)}</span> : null}
            </div>
            <div role="cell" className={k.leads}>
              <Mark mark={row.mark} />
              <span className={k.words}>
                <span className={k.who}>{say(row.who)}</span>
                <span className={k.does}>{say(row.does)}</span>
                {row.through ? <span className={k.detail}>{say(row.through)}</span> : null}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Mark({ mark }: { mark: MatrixRow["mark"] }) {
  if (mark === "agent" || mark === "you") return <Who tone={mark} size={32} />;
  if (mark === "either")
    return (
      <span className={k.both}>
        <Who tone="agent" size={32} />
        <Who tone="you" size={32} />
      </span>
    );
  return (
    <svg className={mark === "stops" ? `${k.sign} ${k.halt}` : k.sign} viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="16" />
      {mark === "stops" ? <path d="M11 11l10 10M21 11L11 21" /> : <path d="M16 9v7.5l4.5 3" />}
    </svg>
  );
}
