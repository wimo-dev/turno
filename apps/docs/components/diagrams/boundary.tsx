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

/** One thing on a side of the edge. */
export interface SideItem {
  what: Words;
  detail?: Words;
  /** What the person asks for to have it on the other side, in amber. */
  asked?: Words;
  /** A drawing over its words, hidden from assistive technology: they say the same. */
  mark?: "vault";
}

/** One side of an edge: what it is, and what is on it. With `file` it is drawn as a file, with its name. */
export interface Side {
  name: Words;
  file?: string;
  items: SideItem[];
  /** What holds for the whole side, under its items. */
  foot?: Words;
}

/** A value that goes from one place to another and stays on one side of an edge. */
export interface Crossing {
  from: Place;
  by: Words;
  to: Destination;
  edge: Words;
  outside: Outside;
}

/**
 * An edge, the one dashed line of the kit, with its words on it. With `from` and `to`, a value
 * goes from the first place to the second, once, when the figure is seen, and on the other side
 * there is only its mark. With `sides`, it parts what is on one side from what is on the other.
 */
export function Boundary(props: Crossing | { sides: [Side, Side]; edge: Words }) {
  return "sides" in props ? <Sides sides={props.sides} edge={props.edge} /> : <Value {...props} />;
}

/** The edge between two blocks: across in a narrow column, upright when they stand side by side. */
export function Upright({ children }: { children: Words }) {
  return (
    <div className={`${k.edge} ${k.upright}`}>
      <span>{say(children)}</span>
    </div>
  );
}

function Sides({ sides: [first, second], edge }: { sides: [Side, Side]; edge: Words }) {
  return (
    <div className={k.sides}>
      <OneSide side={first} />
      <Upright>{edge}</Upright>
      <OneSide side={second} />
    </div>
  );
}

function OneSide({ side }: { side: Side }) {
  return (
    <div className={`${k.side} ${side.file ? k.file : k.open}`}>
      <div className={k.words}>
        <span className={k.big}>{say(side.name, true)}</span>
        {side.file ? (
          <span className={k.detail}>
            <span className={k.code} translate="no">
              {side.file}
            </span>
          </span>
        ) : null}
      </div>
      <ul role="list" className={k.items}>
        {side.items.map((item, i) => (
          // The items of a figure never change order, so the index is a stable key.
          <li key={i} className={item.mark ? `${k.item} ${k.drawn}` : k.item}>
            {item.mark === "vault" ? <VaultDoor /> : null}
            <span className={k.does}>{say(item.what)}</span>
            {item.detail ? <span className={k.detail}>{say(item.detail)}</span> : null}
            {item.asked ? <span className={k.asked}>{say(item.asked)}</span> : null}
          </li>
        ))}
      </ul>
      {side.foot ? <span className={k.detail}>{say(side.foot)}</span> : null}
    </div>
  );
}

/** The door of a vault: two hinges and the wheel that opens it. */
function VaultDoor() {
  return (
    <svg className={k.vault} viewBox="0 0 76 72" fill="none" aria-hidden="true" focusable="false">
      <rect y="15" width="10" height="13" rx="4" />
      <rect y="44" width="10" height="13" rx="4" />
      <rect x="4" width="72" height="72" rx="19" />
      <path d="M40 13v46M20.1 24.5l39.8 23M20.1 47.5l39.8-23" />
      <circle cx="40" cy="36" r="14" />
    </svg>
  );
}

function Value({ from, by, to, edge, outside }: Crossing) {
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
