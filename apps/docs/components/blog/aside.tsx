import type { ReactNode } from "react";
import { blogText } from "./text";

/**
 * A margin note on the paragraph above it:
 *
 *   The box is drawn by Chrome itself, through one call of the DevTools protocol.
 *
 *   <Aside label="Why not a div">
 *   A box drawn in the page would move the page's own layout and show in its screenshots.
 *   </Aside>
 *
 * On a wide screen it sits in the right margin, level with the top of that paragraph; a wide or
 * full figure after it starts below it. Narrower, it is a small box right after the paragraph.
 * `label` is the mono word on top ("Note", or "Nota" under /es, by default). It is a note to the
 * text, not a landmark.
 */
export function Aside({ label, children, lang = "en" }: { label?: string; children?: ReactNode; lang?: string }) {
  return (
    <aside className="b-aside" role="note">
      <p className="b-aside-label">{label ?? blogText(lang).figure.note}</p>
      <div className="b-aside-body">{children}</div>
    </aside>
  );
}
