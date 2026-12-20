"use client";

import { type ReactNode, useRef } from "react";
import { useLandingMotion } from "./landing-motion";
import s from "./shell.module.css";
import { LandingStateProvider, useLanding } from "./state";

/**
 * The frame of the landing: the shared state, the element that carries the identity of the dial
 * (data-id, so the whole page takes its palette), the landing's own tokens, the drifting light
 * behind the page and the main element. Sections are passed as children and may be server
 * components.
 */
export function LandingShell({ children }: { children: ReactNode }) {
  return (
    <LandingStateProvider>
      <Frame>{children}</Frame>
    </LandingStateProvider>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const { identity } = useLanding();
  const root = useRef<HTMLDivElement>(null);
  useLandingMotion(root);
  return (
    <div className={s.shell} data-id={identity}>
      <div ref={root} className={s.page}>
        <div aria-hidden="true" className={`tb-veil ${s.veil}`} />
        <div aria-hidden="true" className={s.veil2} />
        <div aria-hidden="true" className={s.veil3} />
        <main id="top" className={s.main}>
          {children}
        </main>
      </div>
    </div>
  );
}
