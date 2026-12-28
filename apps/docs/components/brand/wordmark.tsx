import type { Ref } from "react";

/*
 * The wordmark: "turno" in the display face where the o is a globe, as in the launch film, with the
 * product word after it ("turno browser"). Its size is the font size of its parent. This is the
 * still form, for the header and the footer; wordmark-motion.tsx animates the same markup.
 * Styles: app/brand.css (tb-wm).
 */

/* The ring's radius: with its 15-unit stroke the globe fills the 100-unit box, as wide as the face's o. */
const R = 42.5;

/**
 * The visible meridians of a globe turned by phi radians: six meridians a sixth of a turn apart,
 * drawn as half ellipses on the front face. Always three strings, empty for the hidden ones.
 */
export function meridians(phi: number): [string, string, string] {
  const out: string[] = [];
  for (let k = 0; k < 6 && out.length < 3; k += 1) {
    const lam = phi + Math.PI / 6 + (k * Math.PI) / 3;
    if (Math.cos(lam) <= 0) continue;
    const rx = Math.max(0.6, Math.abs(Math.sin(lam)) * R);
    out.push(`M0-${R}A${rx.toFixed(2)} ${R} 0 0 ${Math.sin(lam) >= 0 ? 1 : 0} 0 ${R}`);
  }
  while (out.length < 3) out.push("");
  return out as [string, string, string];
}

const STILL = meridians(0);

export interface WordmarkProps {
  /** The product word after the name: "browser" for turno browser, nothing for turno. */
  product?: string;
  className?: string;
}

export function wordmarkLabel(product?: string): string {
  return product ? `turno ${product}` : "turno";
}

/** The markup both forms share; the animated form passes refs to the globe and its meridians. */
export function WordmarkParts({
  product,
  className,
  intro,
  globeRef,
  meridianRefs,
}: WordmarkProps & {
  intro?: boolean;
  globeRef?: Ref<SVGSVGElement>;
  meridianRefs?: [Ref<SVGPathElement>, Ref<SVGPathElement>, Ref<SVGPathElement>];
}) {
  return (
    <span className={className ? `tb-wm ${className}` : "tb-wm"} data-intro={intro ? "" : undefined}>
      <span className="tb-sr">{wordmarkLabel(product)}</span>
      <span aria-hidden="true">turn</span>
      <span aria-hidden="true" className="tb-wm-o">
        <span className="tb-wm-og">o</span>
        <svg ref={globeRef} className="tb-wm-gg" viewBox="-50 -50 100 100" fill="none" stroke="currentColor" focusable="false">
          <circle r={R} strokeWidth="15" />
          <path d={`M-${R} 0H${R}`} strokeWidth="8" />
          {STILL.map((d, i) => (
            <path key={i} ref={meridianRefs?.[i]} d={d || undefined} strokeWidth="8" />
          ))}
        </svg>
      </span>
      {product ? <span aria-hidden="true"> {product}</span> : null}
    </span>
  );
}

/** The still wordmark. */
export function Wordmark(props: WordmarkProps) {
  return <WordmarkParts {...props} />;
}
