"use client";

import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { CHAPTER_OF, type ChapterId, type Identity, MOMENT_OF, type MomentId, nextMoment } from "./data";

/*
 * The state the whole landing shares: the identity of the dial (its palette colors the page), the
 * moment of the hero's window and the open problem below it, which follow each other. Once the
 * reader picks a moment or a problem, the hero stops moving on by itself.
 */

interface LandingState {
  identity: Identity;
  moment: MomentId;
  chapter: ChapterId;
  /** The reader picked a moment or a problem: the moments no longer advance on their own. */
  taken: boolean;
  /** The last change of moment should fly the window out and back (false: switch in place). */
  animate: boolean;
}

interface LandingActions {
  pickIdentity: (id: Identity) => void;
  pickMoment: (id: MomentId) => void;
  pickChapter: (id: ChapterId) => void;
  /** The next moment, unless the reader has picked one. */
  advance: () => void;
}

type Landing = LandingState & LandingActions;

const LandingContext = createContext<Landing | null>(null);

const INITIAL: LandingState = { identity: "school", moment: "signed", chapter: "identities", taken: false, animate: false };

export function LandingStateProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<LandingState>(INITIAL);
  const value = useMemo<Landing>(
    () => ({
      ...state,
      pickIdentity: (identity) => setState((s) => ({ ...s, identity })),
      pickMoment: (moment) => setState((s) => ({ ...s, moment, chapter: CHAPTER_OF[moment], taken: true, animate: true })),
      pickChapter: (chapter) => setState((s) => ({ ...s, chapter, moment: MOMENT_OF[chapter], taken: true, animate: false })),
      advance: () => setState((s) => (s.taken ? s : { ...s, moment: nextMoment(s.moment), animate: true })),
    }),
    [state],
  );
  return <LandingContext.Provider value={value}>{children}</LandingContext.Provider>;
}

export function useLanding(): Landing {
  const value = useContext(LandingContext);
  if (!value) throw new Error("useLanding needs LandingStateProvider (components/browser-landing/shell.tsx)");
  return value;
}
