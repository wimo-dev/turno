import { Orb } from "@/components/brand/orb";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * The engines of docs/browser/engines, each with its flag and the one line the page gives it. The
 * first is the default and takes the whole width where the others stand side by side. The small
 * windows are decorative and carry no words: the identity's profile in Chrome, text only, your own
 * Chrome with the agent connected, another browser on its own profile, a window that is not kept.
 */
type Engine = { name: string; flag: string; line: string; picture: "chrome" | "read" | "attach" | "camoufox" | "webkit" };

const ENGINES: Engine[] = [
  { name: "Chrome (default)", flag: "nothing, or --engine chrome", line: "everything: the identity's own profile, headed", picture: "chrome" },
  { name: "Read mode", flag: "--engine lightpanda", line: "reading pages fast and with little memory, on Lightpanda", picture: "read" },
  { name: "Attach", flag: "--attach auto", line: "working in the Chrome you already have open and signed in", picture: "attach" },
  { name: "Camoufox", flag: "--engine camoufox", line: "a Firefox build, on its own profile", picture: "camoufox" },
  { name: "WebKit", flag: "--engine webkit", line: "an ephemeral context for basic browser actions", picture: "webkit" },
];

function Logo({ file }: { file: string }) {
  return <img className={s.logo} src={`/browser/logos/${file}.png`} alt="" width={34} height={34} />;
}

function Lines({ widths, text }: { widths: number[]; text?: boolean }) {
  return (
    <span className={text ? `${s.lines} ${s.text}` : s.lines}>
      {widths.map((width) => (
        <span key={width} className={s.ln} style={{ width: `${width}%` }} />
      ))}
    </span>
  );
}

/** The shape of the window says what differs: another browser is rounder, one that is not kept is dashed. */
const SHAPE: Partial<Record<Engine["picture"], string>> = { camoufox: s.round, webkit: s.brief };

function Picture({ kind }: { kind: Engine["picture"] }) {
  return (
    <div className={SHAPE[kind] ? `${s.mw} ${SHAPE[kind]}` : s.mw} aria-hidden="true">
      <div className={s.mwb}>
        <i />
        <i />
        <i />
      </div>
      {kind === "chrome" ? (
        <div className={s.mwc}>
          <Logo file="chrome" />
          <Lines widths={[80, 56]} />
        </div>
      ) : null}
      {kind === "read" ? (
        // Text only: Lightpanda lays out no page.
        <div className={s.mwc}>
          <Logo file="lightpanda" />
          <Lines widths={[92, 70, 84, 48]} text />
        </div>
      ) : null}
      {kind === "attach" ? (
        <div className={`${s.mwc} ${s.attach}`}>
          <Logo file="chrome" />
          <span className={s.link} />
          <span className={s.dot} />
        </div>
      ) : null}
      {kind === "camoufox" ? (
        <div className={s.mwc}>
          <Orb size={34} cursor={false} />
          <Lines widths={[74, 50]} />
        </div>
      ) : null}
      {kind === "webkit" ? (
        // No mark of a profile: each session gets a fresh context.
        <div className={s.mwc}>
          <Lines widths={[88, 64, 76]} />
        </div>
      ) : null}
    </div>
  );
}

export function EngineCards() {
  return (
    <DiagramFrame
      title="What each engine is for"
      description="Chrome is the default, for everything: the identity's own profile, headed. Read mode is for reading pages fast and with little memory, on Lightpanda. Attach is for working in the Chrome you already have open and signed in. Camoufox is a Firefox build, on its own profile. WebKit is an ephemeral context for basic browser actions."
    >
      <div className={s.engines}>
        {ENGINES.map((e) => (
          <div key={e.name} className={`${s.bx} ${s.engine}`}>
            <Picture kind={e.picture} />
            <div className={s.about}>
              <span className={s.t}>{e.name}</span>
              <span className={s.flag}>{e.flag}</span>
              <span className={s.n}>{e.line}</span>
            </div>
          </div>
        ))}
      </div>
    </DiagramFrame>
  );
}
