"use client";

import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";

/** The accounts the page talks about, and turno itself: the part that stays when they change. */
export type Tone = "work" | "personal" | "third" | "keep";

/**
 * Each account takes an identity's palette (data-id, app/global.css): work and personal their
 * own, the third account school's. What turno keeps has no identity: it is drawn in the neutral
 * ink. landing.css turns data-tone into --acct (the color) and --acct-soft (its tint) for the
 * element and its children.
 */
const IDENTITY: Record<Tone, "work" | "personal" | "school" | undefined> = {
  work: "work",
  personal: "personal",
  third: "school",
  keep: undefined,
};

/** The attributes that give an element, and what it holds, the colors of a tone. */
export function toneProps(tone: Tone): { "data-tone": Tone; "data-id"?: "work" | "personal" | "school" } {
  const id = IDENTITY[tone];
  return id ? { "data-tone": tone, "data-id": id } : { "data-tone": tone };
}

/** An account, as the status line draws it: a small filled pill with its name in it. */
export function AccountPill({ tone, children, quiet = false }: { tone: Tone; children: ReactNode; quiet?: boolean }) {
  return (
    <span className={`t-pill ${quiet ? "t-pill-quiet" : ""}`} {...toneProps(tone)}>
      <span aria-hidden className="t-pill-dot" />
      {children}
    </span>
  );
}

/** A command the reader can copy with one click: the ink pill of the install command. */
export function CopyCommand({ run, copyLabel, copiedLabel, prompt = "$" }: { run: string; copyLabel: string; copiedLabel: string; prompt?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = () => {
    void navigator.clipboard?.writeText(run).then(() => {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <button type="button" className="t-cmd" onClick={copy} aria-label={`${copyLabel}: ${run}`}>
      <span aria-hidden className="t-cmd-prompt">
        {prompt}
      </span>
      <code className="t-cmd-text">
        {run.split(" ").map((word, index) => (
          // The words of one fixed command: their order never changes.
          <Fragment key={index}>
            {index > 0 ? " " : null}
            <span className="t-cmd-word">{word}</span>
          </Fragment>
        ))}
      </code>
      <span className="t-cmd-state" aria-live="polite">
        {copied ? copiedLabel : copyLabel}
      </span>
    </button>
  );
}
