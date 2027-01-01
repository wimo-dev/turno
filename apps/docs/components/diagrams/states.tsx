import k from "./kit.module.css";
import { Outcome, say, type Words, You } from "./parts";

/** One of two states, and what moves it to the other. */
export interface State {
  /** What the page shows in this state: what a signed-in page shows, or the sign-in form. */
  shows: { proof: string } | "sign-in";
  name: Words;
  /** What holds in this state: a tick or a cross says which. */
  holds: { how: "done" | "stops"; says: Words };
  detail?: Words;
  /** What the person does in it, in amber. */
  asked?: Words;
  moves: Words;
}

/**
 * Two states and what moves one to the other and back. Each state is followed by its own move, so
 * the words go round in the order they are read.
 */
export function States({ states }: { states: [State, State] }) {
  return (
    <ol role="list" className={k.states}>
      {states.map((state, i) => (
        // The two states of a figure never change order, so the index is a stable key.
        <li key={i} className={k.state}>
          <div className={k.is}>
            <Page shows={state.shows} />
            <div className={k.words}>
              <span className={k.big}>{say(state.name, true)}</span>
              <Outcome how={state.holds.how}>{say(state.holds.says)}</Outcome>
            </div>
            {state.detail ? <span className={k.detail}>{say(state.detail)}</span> : null}
            {state.asked ? <span className={k.asked}>{say(state.asked)}</span> : null}
          </div>
          <div className={k.moves}>
            <span>{say(state.moves)}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** A small browser window. The words beside it say what it shows. */
export function Page({ shows }: { shows: State["shows"] }) {
  return (
    <span className={k.page} aria-hidden="true">
      <span className={k.miniBar}>
        <i />
        <i />
        <i />
      </span>
      {shows === "sign-in" ? (
        <span className={k.miniPage}>
          <i />
          <i />
        </span>
      ) : (
        <span className={k.proof}>
          <b>{shows.proof}</b>
          <i />
          <i />
        </span>
      )}
      {shows === "sign-in" ? (
        <span className={k.miniYou}>
          <You size={38} />
        </span>
      ) : null}
    </span>
  );
}
