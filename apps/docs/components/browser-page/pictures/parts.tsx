import type { ReactNode } from "react";
import { AccountPill } from "../../landing/kit";
import s from "./pictures.module.css";

/** A Chrome window that runs, the profile it leaves on disk when closed, or no identity yet. */
export type Win = "open" | "closed" | "none";

/** The frame every picture of the page lives in. Hidden until the chapter is first seen. */
export function Shot({ drawn, armed, children }: { drawn: boolean; armed: boolean; children: ReactNode }) {
  return (
    <div className={s.frame} data-wait={(armed && !drawn) || undefined}>
      <div className={s.inner}>{children}</div>
    </div>
  );
}

/** The window of the identity `school`: its address strip, then whatever the page holds. */
export function Window({ win, url, strip, children }: { win: Win; url: string; strip?: ReactNode; children: ReactNode }) {
  return (
    <div className={s.win} data-win={win}>
      {strip}
      <div className={s.address}>
        <span aria-hidden className={s.lights}>
          <i />
          <i />
          <i />
        </span>
        <span className={s.url}>{url}</span>
        {win === "none" ? null : (
          <AccountPill tone="third" quiet={win === "closed"}>
            school
          </AccountPill>
        )}
      </div>
      {children}
    </div>
  );
}

/** Three bars that stand for a page's text. */
export function Lines() {
  return (
    <span aria-hidden className={s.lines}>
      <i />
      <i />
      <i />
    </span>
  );
}

/** One field of a sign-in form: its name and, once filled, its value (dots for a secret). */
export function Field({ name, value }: { name: string; value?: string }) {
  return (
    <span className={s.field} data-filled={value ? true : undefined}>
      <span>{name}</span>
      <span className={s.value}>{value ?? ""}</span>
    </span>
  );
}

/**
 * The agent cursor as turno-browser draws it on a page someone can see: an arrow and a pill
 * with the agent's name and the identity. `on` sits over the element around it, `beside` flows
 * next to one; `quiet` is an agent that waits.
 */
export function AgentCursor({ at, quiet }: { at: "page" | "field" | "on" | "beside"; quiet?: boolean }) {
  return (
    <span aria-hidden className={s.agentCursor} data-at={at} data-quiet={quiet || undefined}>
      <i />
      <b>Claude Code · school</b>
    </span>
  );
}

/** A person's pointer: an outlined arrow and a pill in the person's tone, so it never reads as the agent's. */
export function PersonPointer({ label }: { label: string }) {
  return (
    <span aria-hidden className={s.personPointer}>
      <svg viewBox="0 0 12 16">
        <path d="M1 1 L11 11 L6.5 11 L3.5 15 Z" />
      </svg>
      <b>{label}</b>
    </span>
  );
}

/** A passkey, drawn as a small key: a ring, a shaft and two teeth. */
export function KeyMark() {
  return (
    <svg aria-hidden viewBox="0 0 16 8" className={s.keyMark}>
      <circle cx="3.5" cy="4" r="2.6" />
      <path d="M6.1 4 H15 M11.5 4 V6.8 M14 4 V6.2" />
    </svg>
  );
}

/** `n` small squares: one per page. */
export function Squares({ n, kind }: { n: number; kind: "run" | "park" }) {
  return (
    <span aria-hidden className={s.squares} data-kind={kind}>
      {Array.from({ length: n }, (_, index) => (
        // Identical marks: their order never changes.
        <i key={index} />
      ))}
    </span>
  );
}
