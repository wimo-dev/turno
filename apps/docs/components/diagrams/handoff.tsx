import k from "./kit.module.css";
import { Outcome, say, type Tone, Who, type Words, You } from "./parts";
import { Orb } from "@/components/brand/orb";

/** One of the parties of a handoff: `id` is what its steps name, `name` is what the reader reads. */
export interface Party {
  id: string;
  name: Words;
  tone: Tone;
}

export interface HandoffStep {
  /** The `id` of the party whose step it is. */
  who: string;
  /** What that party does, in a few words. */
  does: Words;
  detail?: Words;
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
 * the person's in amber. With `stages`, two or three steps of one person stand side by side, each
 * with its object, and one line goes through them.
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
              <Who tone={party.tone} size={36} />
            </span>
            <div className={k.act}>
              <div className={k.words}>
                <span className={k.who}>{say(party.name)}</span>
                <span className={k.does}>{say(step.does)}</span>
                {step.detail ? <span className={k.detail}>{say(step.detail)}</span> : null}
              </div>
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
