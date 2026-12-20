import type { ReactNode } from "react";
import { Callout } from "@/components/docs/cards";
import { CopyCode } from "@/components/docs/code-block";
import { Install } from "@/components/install";

const COMMAND = "turno upgrade";

const TEXT = {
  en: {
    after: "After upgrading",
    one: "One command",
    oneNote:
      "Updates turno with the tool that installed it (npm, pnpm, yarn, bun, Volta, Homebrew or a git checkout), then rewrites the launchers. It also updates an older turno-browser when the same tool (npm, pnpm 10 or yarn) installed both; otherwise it says what to update. One installed with Volta it does not find: update that one yourself.",
    manager: "Or with your package manager",
    then: ["Then run ", ": it rewrites the launchers, checks the config, looks at turno-browser as above and shows what changed."],
  },
  es: {
    after: "Después de actualizar",
    one: "Un comando",
    oneNote:
      "Actualiza turno con la herramienta que lo instaló (npm, pnpm, yarn, bun, Volta, Homebrew o un checkout de git) y después reescribe los lanzadores. También actualiza un turno-browser más antiguo cuando la misma herramienta (npm, pnpm 10 o yarn) instaló los dos; si no, dice qué actualizar. Uno instalado con Volta no lo encuentra: ese lo actualizas tú.",
    manager: "O con tu gestor de paquetes",
    then: ["Después ejecuta ", ": reescribe los lanzadores, revisa la configuración, mira turno-browser como arriba y muestra qué cambió."],
  },
} satisfies Record<string, { after: string; one: string; oneNote: string; manager: string; then: [string, string] }>;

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
export function Upgrade({ after, children, lang = "en" }: { after?: string; children?: ReactNode; lang?: string }) {
  const t = lang === "es" ? TEXT.es : TEXT.en;
  return (
    <div className="d-up">
      <div className="d-up-way">
        <p className="d-up-label">{t.one}</p>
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
        <p className="d-up-note">{t.oneNote}</p>
      </div>
      <div className="d-up-way">
        <p className="d-up-label">{t.manager}</p>
        <Install upgrade />
        <p className="d-up-note">
          {t.then[0]}
          <code>turno upgrade --finish</code>
          {t.then[1]}
        </p>
      </div>
      {children ? (
        <Callout type="info" title={after ?? t.after}>
          {children}
        </Callout>
      ) : null}
    </div>
  );
}
