"use client";

import { type ReactNode, useRef } from "react";
import { useLandingMotion } from "./landing-motion";
import s from "./shell.module.css";
import { LandingStateProvider, useLanding } from "./state";

/**
 * The frame of the landing: the shared state, the element that carries the identity of the dial
 * (data-id, so the whole page takes its palette), the landing's own tokens and the main element.
 * The page has no light of its own: the hero brings its own, around its window. Sections are
 * passed as children and may be server components.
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
        <main id="top" className={s.main}>
          {children}
        </main>
      </div>
    </div>
  );
}
