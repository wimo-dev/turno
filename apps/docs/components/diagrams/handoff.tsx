import k from "./kit.module.css";
import { Outcome, say, type Tone, Who, type Words, Written, type WrittenPiece, You } from "./parts";
import { Orb } from "@/components/brand/orb";

/**
 * One of the parties of a handoff: `id` is what its steps name, `name` is what the reader reads.
 * Besides the agent and the person, a step can be turno's own (the orb without the agent's cursor),
 * a site's (a browser window) or a program's (a terminal window).
 */
export interface Party {
  id: string;
  name: Words;
  tone: Tone | "turno" | "site" | "program";
}

/** One of the things a step goes through, in order, and how it went: it ran, it stopped the rest, or its turn never came. */
export interface Turn {
  what: Words;
  how: "ran" | "stops" | "not-run";
  says: Words;
}

export interface HandoffStep {
  /** The `id` of the party whose step it is. */
  who: string;
  /** What that party does, in a few words. */
  does: Words;
  detail?: Words;
  /** What a machine reads or writes in the step: an address, a command. */
  line?: WrittenPiece[];
  /** What the step goes through, one after the other, up to the one that stops it. */
  goes?: Turn[];
  /** The button the step is about. On the person's step it is drawn large. */
  button?: string;
  /** How the step ends, when that is the point. */
  result?: { how: "done" | "stops"; says: Words };
}

/** A step drawn big, when the reader takes every step. */
export interface HandoffStage {
  /** What the step leaves behind: an identity, a browser window the person signs in to, or the identity with its agent in it. */
  shows: "identity" | "sign-in" | "agent";
  /** The identity's name, on its orb. */
  label?: string;
  does: Words;
  detail?: Words;
  /** What is done once the step is, with a tick. */
  result?: Words;
}

/**
 * Who does what, in order. With `parties` and `steps` it says who has the turn: one row per step,
 * the person's in amber, and a step that goes through several things shows how each one went. With
 * `stages`, two or three steps of one person stand side by side, each with its object, and one
 * line goes through them.
 */
export function Handoff(props: { parties: Party[]; steps: HandoffStep[] } | { stages: HandoffStage[] }) {
  return "stages" in props ? <Stages stages={props.stages} /> : <Steps parties={props.parties} steps={props.steps} />;
}

function Steps({ parties, steps }: { parties: Party[]; steps: HandoffStep[] }) {
  const partyOf = (step: HandoffStep): Party => {
    const party = parties.find((p) => p.id === step.who);
    if (!party) throw new Error(`<Handoff> has no party "${step.who}"`);
    return party;
  };
  return (
    <ol role="list" className={`tb-stg ${k.rows}`}>
      {steps.map((step, i) => {
        const party = partyOf(step);
        const next = steps[i + 1];
        const yours = party.tone === "you";
        const line = next ? `${party.tone}-${partyOf(next).tone}` : undefined;
        return (
          // The steps of a figure never change order, so the index is a stable key.
          <li key={i} className={yours ? `${k.step} ${k.yours}` : k.step} data-line={line}>
            <span className={k.rail}>
              <Mark tone={party.tone} />
            </span>
            <div className={k.act}>
              <div className={k.words}>
                <span className={k.who}>{say(party.name)}</span>
                <span className={k.does}>{say(step.does)}</span>
                {step.detail ? <span className={k.detail}>{say(step.detail)}</span> : null}
                {step.line ? <Written pieces={step.line} /> : null}
              </div>
              {step.goes ? <Turns turns={step.goes} /> : null}
              {step.button || step.result ? (
                <div className={k.what}>
                  {step.button ? <span className={k.button}>{step.button}</span> : null}
                  {step.result ? <Outcome how={step.result.how}>{say(step.result.says)}</Outcome> : null}
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** A line goes from one to the next and ends at the one that stops: the rest stand apart, with no light. */
function Turns({ turns }: { turns: Turn[] }) {
  return (
    <ol role="list" className={k.turns}>
      {turns.map((turn, i) => (
        // The turns of a figure never change order, so the index is a stable key.
        <li key={i} className={k.turn} data-how={turn.how}>
          <svg className={k.turnMark} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
            {turn.how === "ran" ? <path d="M3.5 8.4l3 3 6-6.4" /> : turn.how === "stops" ? <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /> : <path d="M4.5 8h7" />}
          </svg>
          <span className={k.does}>{say(turn.what)}</span>
          <span className={k.went}>{say(turn.says)}</span>
        </li>
      ))}
    </ol>
  );
}

function Mark({ tone }: { tone: Party["tone"] }) {
  if (tone === "turno") return <Orb size={36} cursor={false} dial={false} />;
  if (tone !== "site" && tone !== "program") return <Who tone={tone} size={36} />;
  return (
    <svg className={k.window} viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
      <rect width="36" height="36" rx="12" />
      {tone === "site" ? (
        <path d="M8 13h20M8 13v-1a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3z" />
      ) : (
        <path d="M11 9h14a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3V12a3 3 0 0 1 3-3zM12.5 15l3 3-3 3M18.5 21.5h5" />
      )}
    </svg>
  );
}

function Stages({ stages }: { stages: HandoffStage[] }) {
  return (
    <ol role="list" className={`tb-stg ${k.stages}`}>
      {stages.map((stage, i) => (
        // The steps of a figure never change order, so the index is a stable key.
        <li key={i} className={k.stage}>
          <div className={k.object}>
            {stage.shows === "sign-in" ? (
              <span className={k.mini} aria-hidden="true">
                <span className={k.miniBar}>
                  <i />
                  <i />
                  <i />
                </span>
                <span className={k.miniPage}>
                  <i />
                  <i />
                </span>
                <span className={k.miniYou}>
                  <You size={38} />
                </span>
              </span>
            ) : (
              <>
                <Orb size={76} dial={stage.shows === "agent"} cursor={stage.shows === "agent"} />
                {stage.label ? <span className={k.tag}>{stage.label}</span> : null}
              </>
            )}
          </div>
          <div className={k.words}>
            <span className={k.big}>{say(stage.does, true)}</span>
            {stage.detail ? <span className={k.detail}>{say(stage.detail)}</span> : null}
            {stage.result ? <Outcome how="done">{say(stage.result)}</Outcome> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
