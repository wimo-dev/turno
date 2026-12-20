import type { CSSProperties, ReactNode } from "react";

/** The stagger of a page head as it comes in (tb-in waits var(--tb-i) steps of 70 ms). */
export function step(i: number): CSSProperties {
  return { "--tb-i": i } as CSSProperties;
}

/**
 * A title with its last word in the accent, as the canvas sets its titles ("Get <em>started.</em>").
 * The text stays the same; a title of one word stays whole.
 */
export function accentLast(title: string): ReactNode {
  const at = title.trimEnd().lastIndexOf(" ");
  if (at <= 0) return title;
  return (
    <>
      {title.slice(0, at + 1)}
      <em>{title.slice(at + 1)}</em>
    </>
  );
}
