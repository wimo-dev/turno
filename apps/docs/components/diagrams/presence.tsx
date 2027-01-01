import k from "./kit.module.css";
import { say, type Words } from "./parts";
import { Orb } from "@/components/brand/orb";

/** One value of a setting that says what a person sees of the agent in the browser. */
export interface Level {
  /** The value, as the setting writes it. */
  name: Words;
  /**
   * What is drawn over the page: Chrome's box on the element, the box with the light and the bare
   * orb in the notch, the cursor in the page with the light and the notch, or nothing at all.
   */
  draws: "box" | "box-and-notch" | "cursor" | "nothing";
  does: Words;
  detail?: Words;
}

/**
 * What a person sees of the agent at each value of a setting: a small browser window for each,
 * with the same page in all of them, so what changes is what is drawn over it. The windows are
 * hidden from assistive technology: the words under each one say what it shows.
 */
export function Presence({ levels }: { levels: Level[] }) {
  return (
    <ul role="list" className={k.levels}>
      {levels.map((level, i) => (
        // The levels of a figure never change order, so the index is a stable key.
        <li key={i} className={k.level}>
          <Seen draws={level.draws} />
          <span className={k.big}>{say(level.name, true)}</span>
          <div className={k.words}>
            <span className={k.does}>{say(level.does)}</span>
            {level.detail ? <span className={k.detail}>{say(level.detail)}</span> : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Seen({ draws }: { draws: Level["draws"] }) {
  const inPage = draws === "box-and-notch" || draws === "cursor";
  return (
    <span className={k.seenWindow} aria-hidden="true">
      <span className={k.miniBar}>
        <i />
        <i />
        <i />
      </span>
      <span className={inPage ? `${k.seenPage} ${k.edgeLit}` : k.seenPage}>
        <i />
        <i />
        <span className={k.target}>
          {draws === "box" || draws === "box-and-notch" ? <span className={k.chromeBox} /> : null}
          {draws === "cursor" ? (
            <span className={k.pointer}>
              <svg viewBox="0 0 20 22" focusable="false">
                <path d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" />
              </svg>
              <b />
            </span>
          ) : null}
        </span>
        {inPage ? (
          <span className={k.notch}>
            <Orb size={14} cursor={false} dial={false} />
            {draws === "cursor" ? <b /> : null}
          </span>
        ) : null}
      </span>
    </span>
  );
}
