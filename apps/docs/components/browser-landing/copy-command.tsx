"use client";

import { useEffect, useRef, useState } from "react";
import s from "./closing.module.css";

/**
 * The install command of the closing call as a button that copies it. It shows "Copied" for
 * 1.6 s, and a live region says it to screen readers (the button's own name stays the label).
 */
export function CopyCommand({ command, copy, copied, label }: { command: string; copy: string; copied: string; label: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const onClick = () => {
    void navigator.clipboard?.writeText(command).catch(() => {});
    setDone(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(false), 1600);
  };

  return (
    <>
      <button type="button" aria-label={label} className={s.install} onClick={onClick}>
        <span className={s.wide} aria-hidden="true">
          $
        </span>
        {command}
        <span className={s.copy}>{done ? copied : copy}</span>
      </button>
      <span className="tb-sr" aria-live="polite">
        {done ? copied : ""}
      </span>
    </>
  );
}
