import { Upright } from "./boundary";
import k from "./kit.module.css";
import { type Identity, Outcome, paletteOf, say, type Words } from "./parts";
import { Orb } from "@/components/brand/orb";

/** An identity that agent sessions share. */
export interface SharedIdentity {
  /** The identity's name, beside its orb. */
  label: string;
  /** Its colors. */
  identity?: Identity;
  name: Words;
  /** What the drawing of the tabs says. */
  tabs: Words;
}

/** One identity with its sessions by name, each with its own color and mark: three at most. */
export interface NamedSessions extends SharedIdentity {
  sessions: Words[];
}

/** One of two identities. Its sessions are only drawn, so it takes how many: three at most in a figure. */
export interface CountedSessions extends SharedIdentity {
  sessions: number;
  /** What every session of the identity has in common: who shares, and what. */
  shares?: { who: Words; what: Words };
}

/** What the sessions go through to reach the browser. */
export interface Through {
  name: Words;
  detail?: Words;
}

/** What a session cannot do, and what happens when it tries. */
export interface Refusal {
  does: Words;
  says: Words;
}

/** What ends, and what goes on after it. */
export interface Lasting {
  ends: Words;
  lasts: Words;
}

/** What is said under the browser: what a session cannot do there, or what goes on when one ends. */
type Under = { refuses: Refusal } | { stays: Lasting };

/**
 * Agent sessions on one identity's browser, each in its own tabs. A session has a color and a
 * mark (a dot, a ring, a half), the same on its name and on its tabs, so color alone never says
 * whose tab it is. With one identity the sessions stand over the browser and reach it `through` a
 * server, and under it stands what a session cannot do there (`refuses`) or what goes on when one
 * ends (`stays`); with two, the identities stand side by side with an edge between them.
 */
export function Sessions(props: ({ on: NamedSessions; through: Through } & Under) | { apart: [CountedSessions, CountedSessions]; edge: Words }) {
  if ("on" in props) return <OneBrowser {...props} />;
  const [first, second] = props.apart;
  return (
    <div className={k.sides}>
      <Apart of={first} since={0} />
      <Upright>{props.edge}</Upright>
      <Apart of={second} since={first.sessions} />
    </div>
  );
}

function OneBrowser({ on, through, ...under }: { on: NamedSessions; through: Through } & Under) {
  return (
    <div className={on.identity ? `${k.shared} ${paletteOf(on.identity)}` : k.shared}>
      <Names sessions={on.sessions} />
      <div className={k.server}>
        <span className={k.does}>{say(through.name)}</span>
        {through.detail ? <span className={k.detail}>{say(through.detail)}</span> : null}
      </div>
      <div className={k.browser}>
        <Head of={on} />
        <Tabs count={on.sessions.length} since={0} />
        <span className={k.detail}>{say(on.tabs)}</span>
      </div>
      <div className={k.refuses}>
        <span className={k.does}>{say("stays" in under ? under.stays.ends : under.refuses.does)}</span>
        {"stays" in under ? <Outcome how="done">{say(under.stays.lasts)}</Outcome> : <Outcome how="stops">{say(under.refuses.says)}</Outcome>}
      </div>
    </div>
  );
}

/** `since` counts the sessions drawn before these, so that no two share a color and a mark. */
function Apart({ of, since }: { of: CountedSessions; since: number }) {
  return (
    <div className={of.identity ? `${k.side} ${k.apart} ${paletteOf(of.identity)}` : `${k.side} ${k.apart}`}>
      <Head of={of} />
      <div className={k.own}>
        <Tabs count={of.sessions} since={since} />
        <span className={k.detail}>{say(of.tabs)}</span>
      </div>
      {of.shares ? (
        <span className={`${k.words} ${k.shares}`}>
          <span className={k.detail}>{say(of.shares.who)}</span>
          <span className={k.does}>{say(of.shares.what)}</span>
        </span>
      ) : null}
    </div>
  );
}

function Head({ of }: { of: SharedIdentity }) {
  return (
    <div className={k.head}>
      <Orb size={40} cursor={false} dial={false} />
      <span className={k.words}>
        <span className={k.big}>{say(of.name, true)}</span>
        <span className={k.detail}>
          <span className={k.code} translate="no">
            {of.label}
          </span>
        </span>
      </span>
    </div>
  );
}

function Names({ sessions }: { sessions: Words[] }) {
  return (
    <ul role="list" className={k.names}>
      {sessions.map((name, i) => (
        // The sessions of a figure never change order, so the index is a stable key.
        <li key={i} className={k.session} data-session={i}>
          <Badge />
          <span className={k.does}>{say(name)}</span>
        </li>
      ))}
    </ul>
  );
}

/** One stack per session: its tabs, the front one with its mark, and its cursor at work on the page. */
function Tabs({ count, since }: { count: number; since: number }) {
  return (
    <div className={k.tabs} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className={`${k.session} ${k.tab}`} data-session={since + i}>
          <span className={k.tabTop}>
            <Badge />
            <i />
          </span>
          <span className={k.tabPage}>
            <i />
            <i />
            <svg viewBox="0 0 20 22" focusable="false">
              <path d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" />
            </svg>
          </span>
        </span>
      ))}
    </div>
  );
}

/** A session's color with its mark: a dot, a ring or a half. */
function Badge() {
  return (
    <span className={k.badge} aria-hidden="true">
      <i />
    </span>
  );
}
