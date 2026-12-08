import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import type { ReactNode } from "react";

/*
 * The blog's social card, 1200x630, made when the site is built: one for each post
 * (app/og/blog/[slug]/card.png) and one for the list of posts (app/og/blog/card.png). It is the
 * blog's page in small: the paper and ink of the site's light theme (app/global.css), the blue
 * thread down the left edge with a knot where the page hangs, the headline in Geist, an optional
 * number (a post's `stat`) on the right and a line of small facts at the foot. Geist only: the
 * reading serif is a web font of the blog's pages, not a file at build time.
 */

const PAPER = "#ffffff";
export const INK = "#0b0c0f";
const DIM = "#565b66";
const LINE = "#e2e3e7";
const BLUE = "#2457f5";

const FONTS = join(process.cwd(), "node_modules/geist/dist/fonts");

/** The turno mark of components/logo.tsx in the colors of the light theme, for the foot of a card. */
export function CardMark({ height }: { height: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="4 12 56 44" width={(height * 56) / 44} height={height}>
      <circle cx="18" cy="20" r="6" fill="#acbffb" />
      <circle cx="32" cy="20" r="6" fill="#809ef9" />
      <circle cx="46" cy="20" r="6" fill="#5079f7" />
      <rect x="8" y="36" width="48" height="16" rx="8" fill={BLUE} />
    </svg>
  );
}

export async function blogCard({ headline, stat, foot }: { headline: string; stat?: { value: string; label: string }; foot: ReactNode }) {
  const [regular, semibold, mono] = await Promise.all([
    readFile(join(FONTS, "geist-sans/Geist-Regular.ttf")),
    readFile(join(FONTS, "geist-sans/Geist-SemiBold.ttf")),
    readFile(join(FONTS, "geist-mono/GeistMono-Regular.ttf")),
  ]);
  // A long headline steps down so it stays within four lines beside a stat.
  const size = headline.length > 70 ? 56 : headline.length > 40 ? 64 : 76;

  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: PAPER, color: INK, fontFamily: "Geist" }}>
      <div style={{ position: "absolute", left: 79, top: 0, bottom: 0, width: 2, background: BLUE }} />
      <div style={{ position: "absolute", left: 72, top: 74, width: 16, height: 16, background: BLUE }} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", flexGrow: 1, padding: "64px 72px 64px 128px" }}>
        <div style={{ display: "flex", fontFamily: "Geist Mono", fontSize: 22, letterSpacing: "0.14em", color: INK }}>TURNO BLOG</div>
        <div style={{ display: "flex", gap: 56, alignItems: "flex-end" }}>
          <div style={{ display: "flex", flexGrow: 1, flexBasis: 0, fontSize: size, fontWeight: 600, lineHeight: 1.08, letterSpacing: "-0.025em", textWrap: "balance" }}>{headline}</div>
          {stat ? (
            <div style={{ display: "flex", flexDirection: "column", width: 300, paddingTop: 20, borderTop: `2px solid ${INK}` }}>
              <div style={{ display: "flex", fontFamily: "Geist Mono", fontSize: stat.value.length > 6 ? 64 : stat.value.length > 5 ? 80 : 104, whiteSpace: "nowrap", lineHeight: 1, letterSpacing: "-0.04em", color: BLUE }}>{stat.value}</div>
              <div style={{ display: "flex", marginTop: 16, fontSize: 22, lineHeight: 1.3, color: DIM }}>{stat.label}</div>
            </div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 28, paddingTop: 24, borderTop: `1px solid ${LINE}`, fontFamily: "Geist Mono", fontSize: 22, letterSpacing: "0.08em", color: DIM }}>
          {foot}
        </div>
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
      fonts: [
        { name: "Geist", data: regular, weight: 400, style: "normal" },
        { name: "Geist", data: semibold, weight: 600, style: "normal" },
        { name: "Geist Mono", data: mono, weight: 400, style: "normal" },
      ],
    },
  );
}
