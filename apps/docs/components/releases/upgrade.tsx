import type { ReactNode } from "react";
import { Callout } from "@/components/docs/cards";
import { CopyCode } from "@/components/docs/code-block";
import { Install } from "@/components/install";

const COMMAND = "turno upgrade";

/**
 * How to upgrade: `turno upgrade`, the same with each package manager, and, as children, what to
 * run afterwards when a version needs it:
 *
 *   <Upgrade>
 *   Run `turno mcp sync` once: ...
 *   </Upgrade>
 *
 * Without children it is only the commands, as on the list of releases. Drawn as the canvas
 * upgrade: the dark code block with its Copy button, the install tabs, then what to run after in
 * the info note.
 */
export function Upgrade({ after = "After upgrading", children }: { after?: string; children?: ReactNode }) {
  return (
    <div className="d-up">
      <div className="d-up-way">
        <p className="d-up-label">One command</p>
        <div className="tb-cb d-up-cb not-prose">
          <div className="tb-cbh">
            <span aria-hidden className="tb-cbd">
              <i />
              <i />
              <i />
            </span>
            <span>terminal</span>
            <CopyCode text={COMMAND} />
          </div>
          <pre>
            <code>
              <span aria-hidden className="tb-cb-p">
                ${" "}
              </span>
              {COMMAND}
            </code>
          </pre>
        </div>
        <p className="d-up-note">
          Updates turno with the tool that installed it (npm, pnpm, yarn, bun, Volta, Homebrew or a git checkout), then rewrites the
          launchers. It also updates an older turno-browser when the same tool (npm, pnpm 10 or yarn) installed both; otherwise it says what
          to update. One installed with Volta it does not find: update that one yourself.
        </p>
      </div>
      <div className="d-up-way">
        <p className="d-up-label">Or with your package manager</p>
        <Install upgrade />
        <p className="d-up-note">
          Then run <code>turno upgrade --finish</code>: it rewrites the launchers, checks the config, looks at turno-browser as above and shows
          what changed.
        </p>
      </div>
      {children ? (
        <Callout type="info" title={after}>
          {children}
        </Callout>
      ) : null}
    </div>
  );
}
