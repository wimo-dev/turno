import { Children, Fragment, type CSSProperties, type ReactNode } from "react";

/** The stagger of a page head as it comes in (tb-in waits var(--tb-i) steps of 70 ms). */
export function step(i: number): CSSProperties {
  return { "--tb-i": i } as CSSProperties;
}

/**
 * The hyphens of a title, each in a span that the stylesheet opens a little (tb-hy in app/brand.css).
 * The display face has no kerning for a hyphen, so the one of a package name would touch its
 * letters. The text, what is read aloud and what is copied stay the same. Every text the site sets
 * in the display face at a tight tracking and does not write itself (a title, a heading of a page,
 * a name from the content) goes through this or through openHyphensIn.
 */
export function openHyphens(text: string): ReactNode {
  if (!text.includes("-")) return text;
  return text.split("-").map((part, i) => (
    // The parts of a title never change order, so the index is a stable key.
    <Fragment key={i}>
      {i > 0 ? <span className="tb-hy">-</span> : null}
      {part}
    </Fragment>
  ));
}

/**
 * The same for children that may mix text and elements, as the heading of an MDX page does: the
 * strings get the spans, the elements (code, a link) stay as they are.
 */
export function openHyphensIn(children: ReactNode): ReactNode {
  return Children.map(children, (child) => (typeof child === "string" ? openHyphens(child) : child));
}

/**
 * A title with its last word in the accent, as every title of the site ("Get <em>started.</em>").
 * The text stays the same; a title of one word stays whole.
 */
export function accentLast(title: string): ReactNode {
  const at = title.trimEnd().lastIndexOf(" ");
  if (at <= 0) return openHyphens(title);
  return (
    <>
      {openHyphens(title.slice(0, at + 1))}
      <em>{openHyphens(title.slice(at + 1))}</em>
    </>
  );
}
