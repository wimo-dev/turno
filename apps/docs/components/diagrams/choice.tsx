import k from "./kit.module.css";
import { Outcome, say, Who, type Words } from "./parts";
import { Page, type State } from "./states";

/** One of a list where the first that is there is taken. */
export interface Option {
  name: Words;
  /** When it is there. */
  when?: Words;
  detail?: Words;
}

/** One of two paths: whose it is, when it is taken, and what happens on it, in order. */
export interface Path {
  tone: "agent" | "you";
  when: Words;
  /** Where it ends, with a tick. */
  ends: Words;
  steps: { does: Words; detail?: Words }[];
}

/** One of two paths that end at a page: when it is taken, what happens on it, and what the page shows at its end. */
export interface PathToPage {
  when: Words;
  steps: { does: Words; detail?: Words }[];
  shows: State["shows"];
  ends: { how: "done" | "stops"; says: Words };
}

/**
 * A question with a few answers. With `first`, a list where the first that is there is taken:
 * the line falls from one to the next, `next` is said on the way, and `otherwise` is what is left
 * when none is there. With `paths`, what is on the page (`asks`) goes one of two ways, and the person's
 * is in amber. A path that ends at a page has no one's color: what the page shows is drawn at its end.
 */
export function Choice(props: { first: Option[]; next: Words; otherwise: Option } | { asks: Words; paths: [Path, Path] | [PathToPage, PathToPage] }) {
  return "paths" in props ? <Fork asks={props.asks} paths={props.paths} /> : <First {...props} />;
}

function First({ first, next, otherwise }: { first: Option[]; next: Words; otherwise: Option }) {
  return (
    <ol role="list" className={`tb-stg ${k.falls}`}>
      {[...first, otherwise].map((option, i) => (
        // The options of a figure never change order, so the index is a stable key.
        <li key={i} className={i === first.length ? `${k.option} ${k.none}` : k.option}>
          {i > 0 ? <span className={k.next}>{say(next)}</span> : null}
          <div className={k.answer}>
            <div className={k.words}>
              <span className={k.big}>{say(option.name, true)}</span>
              {option.when ? <span className={k.when}>{say(option.when)}</span> : null}
            </div>
            {option.detail ? <span className={k.detail}>{say(option.detail)}</span> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Fork({ asks, paths }: { asks: Words; paths: (Path | PathToPage)[] }) {
  return (
    <div className={k.fork}>
      <div className={k.asks}>{say(asks, true)}</div>
      <ul role="list" className={k.paths}>
        {paths.map((path, i) =>
          // The paths of a figure never change order, so the index is a stable key.
          "shows" in path ? (
            <li key={i} className={`${k.path} ${k.toPage}`}>
              <span className={k.big}>{say(path.when, true)}</span>
              <Along steps={path.steps} />
              <div className={k.lands}>
                <Page shows={path.shows} />
                <Outcome how={path.ends.how}>{say(path.ends.says)}</Outcome>
              </div>
            </li>
          ) : (
            <li key={i} className={k.path} data-tone={path.tone}>
              <div className={k.head}>
                <Who tone={path.tone} size={40} />
                <span className={k.big}>{say(path.when, true)}</span>
              </div>
              <Along steps={path.steps} />
              {path.tone === "you" ? <span className={k.asked}>{say(path.ends)}</span> : <Outcome how="done">{say(path.ends)}</Outcome>}
            </li>
          ),
        )}
      </ul>
    </div>
  );
}

function Along({ steps }: { steps: Path["steps"] }) {
  return (
    <ol role="list" className={k.along}>
      {steps.map((step, i) => (
        <li key={i} className={k.words}>
          <span className={k.does}>{say(step.does)}</span>
          {step.detail ? <span className={k.detail}>{say(step.detail)}</span> : null}
        </li>
      ))}
    </ol>
  );
}
