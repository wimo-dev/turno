import k from "./kit.module.css";
import { Outcome, say, type Tone, Who, type Words } from "./parts";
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

/**
 * One side of an edge: what it is, and what is on it. With `file` it is drawn as a file, with its
 * name. With `mark` a drawing stands by its name: whose side it is, the agent's or the person's, or
 * the door of a vault. `tabs` draws that many browser tabs of the one whose side it is.
 */
export interface Side {
  name: Words;
  file?: string;
  mark?: Tone | "vault";
  tabs?: number;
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

/** One way out: where it goes, and a few words on what goes there. */
export interface WayOut {
  to: Words;
  what?: Words;
}

/** The ways out that belong together, under their name. */
export interface WaysOf {
  of: Words;
  out: WayOut[];
}

/** What stays on the inside, and the ways out, each under what it belongs to. */
export interface Ways {
  within: {
    name: Words;
    is?: Words;
    /** What stays: its name for all of it, with a tick, and each thing. */
    keeps: { name: Words; items: { what: Words; detail?: Words }[] };
  };
  edge: Words;
  /** In two columns, side by side when they fit and one under the other when they do not. */
  ways: [WaysOf[], WaysOf[]];
}

/**
 * An edge, the one dashed line of the kit, with its words on it. With `from` and `to`, a value
 * goes from the first place to the second, once, when the figure is seen, and on the other side
 * there is only its mark. With `sides`, it parts what is on one side from what is on the other.
 * With `within` and `ways`, a line leaves what is inside and branches to each place it reaches.
 */
export function Boundary(props: Crossing | Ways | { sides: [Side, Side]; edge: Words }) {
  if ("ways" in props) return <Out {...props} />;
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
    <div className={side.file ? `${k.side} ${k.file}` : side.mark ? `${k.side} ${k.marked}` : k.side} data-mark={side.mark}>
      {side.mark ? (
        <div className={k.head}>
          {side.mark === "vault" ? <VaultDoor /> : <Who tone={side.mark} size={40} />}
          <span className={k.big}>{say(side.name, true)}</span>
        </div>
      ) : (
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
      )}
      {side.tabs && side.mark && side.mark !== "vault" ? <SideTabs who={side.mark} count={side.tabs} /> : null}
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

/** The tabs of a side, each with the mark of whose they are. The words of the side say the same. */
function SideTabs({ who, count }: { who: Tone; count: number }) {
  return (
    <div className={k.tabs} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className={k.tab}>
          <span className={k.tabTop}>
            <Who tone={who} size={20} />
            <i />
          </span>
          <span className={k.tabPage}>
            <i />
            <i />
          </span>
        </span>
      ))}
    </div>
  );
}

function Out({ within, edge, ways }: Ways) {
  return (
    <div>
      <div className={k.within}>
        <div className={k.head}>
          <Orb size={52} cursor={false} dial={false} />
          <div className={k.words}>
            <span className={k.big}>{say(within.name, true)}</span>
            {within.is ? <span className={k.detail}>{say(within.is)}</span> : null}
          </div>
        </div>
        <div className={k.keeps}>
          <Outcome how="done">{say(within.keeps.name)}</Outcome>
          <ul role="list" className={k.kept}>
            {within.keeps.items.map((item, i) => (
              // The items of a figure never change order, so the index is a stable key.
              <li key={i} className={k.item}>
                <span className={k.does}>{say(item.what)}</span>
                {item.detail ? <span className={k.detail}>{say(item.detail)}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className={k.out}>
        <div className={k.edge}>
          <span>{say(edge)}</span>
        </div>
        <div className={k.ways}>
          {ways.map((column, c) => (
            <ul key={c} role="list" className={k.lane}>
              {column.map((group, i) => (
                <li key={i} className={k.group}>
                  <span className={k.of}>{say(group.of, true)}</span>
                  <ul role="list" className={k.reaches}>
                    {group.out.map((way, j) => (
                      <li key={j} className={k.reach}>
                        <span className={k.does}>{say(way.to)}</span>
                        {way.what ? <span className={k.detail}>{say(way.what)}</span> : null}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ))}
        </div>
      </div>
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
