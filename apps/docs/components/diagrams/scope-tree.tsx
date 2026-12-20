import { Fragment } from "react";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * A decision tree for a server's scope in mcp.toml: three questions, four answers
 * (docs/mcp.md, "Choosing a scope" and "Browsers"). Each question leads right to its answer
 * ("yes") and down to the next question ("no"); the answers are the subject, in the accent.
 */
const STEPS: { question: string; scope: string; config: string; note: string }[] = [
  {
    question: "Does it keep state per conversation, like a throwaway browser?",
    scope: "session",
    config: 'scope = "session"',
    note: "one process per agent session, stopped when it ends",
  },
  {
    question: "Does it read the folder it runs in, like a code index or a linter?",
    scope: "project",
    config: 'scope = "project"',
    note: "one process per git repository",
  },
  {
    question: "Can only one session use it at a time, or does it ask the user questions?",
    scope: "exclusive",
    config: "exclusive = true",
    note: "shared, one session at a time (a signed-in browser)",
  },
];

function Answer({ scope, config, note, className }: { scope: string; config: string; note: string; className: string }) {
  return (
    <div className={`${s.bx} ${s.acc} ${className}`}>
      <div className={s.answerHead}>
        <span className={s.t}>{scope}</span>
        <span className={s.cfg}>{config}</span>
      </div>
      <span className={s.n}>{note}</span>
    </div>
  );
}

export function ScopeTree() {
  return (
    <DiagramFrame title="The scope of an MCP server" description="A decision tree to choose the scope of an MCP server: session, project, exclusive or shared">
      <div className={s.scope}>
        {STEPS.map(({ question, scope, config, note }) => (
          <Fragment key={scope}>
            <div className={`${s.bx} ${s.question}`}>{question}</div>
            <div className={s.ar}>yes</div>
            <Answer scope={scope} config={config} note={note} className={s.answer} />
            <div className={s.down}>
              <span className={s.dn} aria-hidden="true" />
              <span>no</span>
            </div>
          </Fragment>
        ))}
        <Answer scope="shared" config='scope = "shared" (the default)' note="one process for every session: API clients, docs, search" className={s.final} />
      </div>
    </DiagramFrame>
  );
}
