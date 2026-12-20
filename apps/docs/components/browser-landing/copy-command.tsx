"use client";

import s from "./closing.module.css";
import { useCopy } from "./use-copy";

/**
 * The install command of the closing call as a button that copies it. For 1.6 s it says whether
 * the copy worked, and a live region says it to screen readers (the button's own name stays the
 * label).
 */
export function CopyCommand({
  command,
  copy,
  copied,
  failed,
  label,
}: {
  command: string;
  copy: string;
  copied: string;
  failed: string;
  label: string;
}) {
  const [state, write] = useCopy(1600);
  const note = state === "copied" ? copied : state === "failed" ? failed : "";

  return (
    <>
      <button type="button" aria-label={label} className={s.install} onClick={() => write(command)}>
        <span className={s.wide} aria-hidden="true">
          $
        </span>
        {command}
        <span className={s.copy}>{note || copy}</span>
      </button>
      <span className="tb-sr" aria-live="polite">
        {note}
      </span>
    </>
  );
}
