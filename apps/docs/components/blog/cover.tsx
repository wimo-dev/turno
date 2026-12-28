import type { CSSProperties, ReactNode } from "react";
import { releasedPackage } from "@/components/releases/data";
import type { PostPage } from "@/lib/blog";
import type { Tag } from "@/lib/blog-frontmatter";
import { postPalette } from "./tags";

/*
 * The cover of a post, made from its own frontmatter: no image file, no
 * network. A post with a `stat` gets its number large on the dark cover with its label, and two
 * bars when the number itself says how they compare (a change in percent or a multiple). A post
 * without one gets the drawing of its first tag, with the version it is about when it names a
 * release. The colors are the palette of the first tag. Styles: app/blog.css.
 */

/** Where the cover sits: the latest post on the list, a card, the side of a card in a row, a post's head. */
export type CoverKind = "feature" | "card" | "side" | "post";

/** The drawing of each tag on a cover without a number. */
const MOTIF: Record<Tag, "orb" | "box"> = {
  research: "orb",
  design: "orb",
  benchmarks: "orb",
  performance: "orb",
  debugging: "box",
};

/**
 * About how wide a stat is in Host Grotesk at 600, in em: the cover sizes the number by it so a
 * short one is large and a long one still fits (app/blog.css divides the cover's width by it).
 */
function ems(value: string): number {
  let width = 0;
  for (const ch of value) {
    if (/\d/.test(ch)) width += 0.6;
    else if (ch === "." || ch === ",") width += 0.18;
    else if (ch === " ") width += 0.26;
    else if (ch === "%") width += 0.81;
    else if (ch === "-") width += 0.44;
    else if ("+\u2212<>~".includes(ch)) width += 0.54;
    else if (ch === "W") width += 0.96;
    else if (ch === "M") width += 0.82;
    else if (/[A-Z]/.test(ch)) width += 0.62;
    else if (ch === "m" || ch === "w") width += 0.85;
    else width += 0.52;
  }
  return Math.max(1.8, Math.round(width * 100) / 100);
}

/**
 * The two bars a number implies by itself, each as a share of the longer: "-19.4%" is 1 against
 * 0.806, "2x" is 1 against 2. The first is the one it is compared with. Anything else draws none.
 */
function statBars(value: string): [number, number] | undefined {
  const percent = /^([-+]?\d+(?:\.\d+)?)%$/.exec(value);
  const times = /^(\d+(?:\.\d+)?)x$/i.exec(value);
  let ratio: number | undefined;
  if (percent) ratio = 1 + Number(percent[1]) / 100;
  else if (times) ratio = Number(times[1]);
  if (ratio === undefined || ratio <= 0 || ratio > 20) return undefined;
  const longer = Math.max(1, ratio);
  return [1 / longer, ratio / longer];
}

/** The attributes of tb-cnt (components/brand/motion.tsx) for a number with a suffix, or none. */
function counter(value: string): { "data-to": string; "data-dec": string; "data-suf": string } | undefined {
  const match = /^(-?\d+(?:\.(\d+))?)(\D*)$/.exec(value);
  if (!match) return undefined;
  return { "data-to": match[1]!, "data-dec": String(match[2]?.length ?? 0), "data-suf": match[3]! };
}

const percent = (share: number) => `${(share * 100).toFixed(2)}%`;

export function Cover({ page, kind, children }: { page: PostPage; kind: CoverKind; children?: ReactNode }) {
  const { stat, tags, releases } = page.data;
  const palette = postPalette(tags);

  if (!stat) {
    const motif = MOTIF[tags[0]!];
    const version = motif === "orb" && releases?.[0] ? releasedPackage(releases[0]).version : undefined;
    return (
      <div className={`b-cov ${palette}`} data-kind={kind} data-motif={motif}>
        <div className="b-cov-art" aria-hidden>
          {motif === "orb" ? (
            <>
              <i className="b-mo b-mo-halo" />
              <i className="b-mo" />
              {version ? <span className="b-cov-v">{version}</span> : null}
            </>
          ) : (
            <>
              <span className="b-cov-box" />
              <span className="b-cov-box b-cov-box-at" />
              <svg className="b-cov-cursor" width="30" height="30" viewBox="0 0 24 24">
                <path d="M5 3l14 7.5-6.2 1.7L10.4 19z" fill="#fff" stroke="#0d0d10" strokeWidth="1.4" strokeLinejoin="round" />
              </svg>
            </>
          )}
        </div>
        {children ? <div className="b-cov-r">{children}</div> : null}
      </div>
    );
  }

  const bars = kind === "side" ? undefined : statBars(stat.value);
  const count = kind === "feature" || kind === "post" ? counter(stat.value) : undefined;
  return (
    <div className={`b-cov ${palette}${bars ? " tb-bars" : ""}`} data-kind={kind} data-stat="">
      <div className="b-stw">
        <span className={count ? "b-st tb-cnt" : "b-st"} style={{ "--b-em": ems(stat.value) } as CSSProperties} {...(count ?? {})}>
          {stat.value}
        </span>
        <span className="b-cl">{stat.label}</span>
      </div>
      {bars || children ? (
        <div className="b-cov-r">
          {bars ? (
            <div className="b-cbars" aria-hidden>
              {bars.map((share, i) => (
                <span key={i} className="b-cbar">
                  <span className="b-cbar-f tb-grow" data-base={i === 0 ? "" : undefined} style={{ width: percent(share) }} />
                </span>
              ))}
            </div>
          ) : null}
          {children}
        </div>
      ) : null}
    </div>
  );
}
