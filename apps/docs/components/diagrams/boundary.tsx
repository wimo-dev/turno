import k from "./kit.module.css";
import { Outcome, say, type Words } from "./parts";
import { Orb } from "@/components/brand/orb";

/** A place the value may be in. */
export interface Place {
  name: Words;
  /** What the place is, in a line. For a page, its address as `{ code }`. */
  is: Words;
  /** The name of the value there. It is drawn as dots, never as a value. */
  holds: string;
}

/** The place the value goes to: what happened there, with a tick, and what it holds for. */
export interface Destination extends Place {
  result: Words;
  detail?: Words;
}

/** What is on the other side: who is there, and what it reads in place of the value. */
export interface Outside {
  name: Words;
  reads: { mark: string; where: Words }[];
}

/**
 * An edge, and a value that stays on one side of it. The value goes from the first place to the
 * second, once, when the figure is seen; the edge is the one dashed line of the kit, with its
 * words on it; on the other side there is only the mark.
 */
export function Boundary({ from, by, to, edge, outside }: { from: Place; by: Words; to: Destination; edge: Words; outside: Outside }) {
  return (
    <div className={k.boundary}>
      <div className={k.inside}>
        <div className={k.place}>
          <Holding place={from} />
        </div>
        <div className={k.way}>
          <span className={k.by}>{say(by)}</span>
          <span className={k.track} aria-hidden="true">
            <span className={k.carry}>
              <i>
                <b />
                <b />
                <b />
                <b />
              </i>
            </span>
          </span>
        </div>
        <div className={`${k.place} ${k.arrives}`}>
          <Holding place={to} />
          <div className={k.words}>
            <Outcome how="done">{say(to.result)}</Outcome>
            {to.detail ? <span className={k.detail}>{say(to.detail)}</span> : null}
          </div>
        </div>
      </div>
      <div className={k.edge}>
        <span>{say(edge)}</span>
      </div>
      <div className={k.outside}>
        <Orb size={52} cursor dial={false} />
        <span className={k.big}>{say(outside.name, true)}</span>
        <ul role="list" className={k.reads}>
          {outside.reads.map((read) => (
            <li key={read.mark}>
              <span className={k.detail}>{say(read.where)}</span>
              <span className={k.seen} translate="no">
                {read.mark}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function Holding({ place }: { place: Place }) {
  return (
    <>
      <span className={k.does}>{say(place.name)}</span>
      <span className={k.detail}>{say(place.is)}</span>
      <span className={k.value}>
        <span className={k.holds}>{place.holds}</span>
        <span className={k.dots} aria-hidden="true">
          ••••••••
        </span>
      </span>
    </>
  );
}
