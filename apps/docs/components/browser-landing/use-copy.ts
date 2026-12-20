import { useCallback, useEffect, useRef, useState } from "react";

export type CopyState = "idle" | "copied" | "failed";

/**
 * Copies text to the clipboard and keeps the outcome for `ms` milliseconds: "copied" once the
 * clipboard has taken it, "failed" when it refuses (a denied permission) or there is none (a page
 * not served over HTTPS). The state is only set after the clipboard answers.
 */
export function useCopy(ms: number): [CopyState, (text: string) => void] {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
    };
  }, []);

  const show = useCallback(
    (next: CopyState) => {
      if (!alive.current) return;
      setState(next);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setState("idle"), ms);
    },
    [ms],
  );

  const copy = useCallback(
    (text: string) => {
      if (!navigator.clipboard) {
        show("failed");
        return;
      }
      navigator.clipboard.writeText(text).then(
        () => show("copied"),
        () => show("failed"),
      );
    },
    [show],
  );

  return [state, copy];
}
