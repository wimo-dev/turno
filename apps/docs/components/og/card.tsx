import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import type { ReactNode } from "react";

/*
 * The site's social card, 1200x630, made when the site is built: one for each post
 * (app/og/blog/[slug]/card.png) and one for the list of posts (app/og/blog/card.png). It is the
 * redesign in small, on the dark page (app/global.css, .dark): the washes of an identity palette
 * behind, the orb and the wordmark at the top, the title in Host Grotesk, a post's `stat`
 * large in the accent when it has one, and a line of small facts in mono at the foot. A post
 * takes the palette of its first tag (components/blog/tags.tsx); the list takes work's.
 * Fonts are files read at build time: Geist from the geist package, Host Grotesk (its 600 cut)
 * from app/og/_fonts (SIL Open Font License, its OFL.txt beside it).
 */

const PAGE = "#0b0b12";
export const INK = "#f2f0fa";
const MUTED = "#a5a1b6";
const LINE = "rgba(242, 240, 250, 0.12)";

/** The three stops of each identity palette (app/global.css, also as rgb for the washes), the shade of its orb and its accent on the dark page. */
const PALETTES = {
  work: { a: "#2457f5", a2: "#8b6cf7", a3: "#ffbe7a", shade: "#193dac", at: "#96aefa", rgb: ["36, 87, 245", "139, 108, 247", "255, 190, 122"] },
  personal: { a: "#0b7a5e", a2: "#2ea8c9", a3: "#d9e86a", shade: "#085542", at: "#8abfb2", rgb: ["11, 122, 94", "46, 168, 201", "217, 232, 106"] },
  client: { a: "#c8381d", a2: "#f0457e", a3: "#ffc94d", shade: "#8c2714", at: "#e5a092", rgb: ["200, 56, 29", "240, 69, 126", "255, 201, 77"] },
} as const;

export type CardPalette = keyof typeof PALETTES;

/** The palette of a tb-pal-* class (components/blog/tags.tsx). */
export function cardPalette(className: string): CardPalette {
  return className === "tb-pal-c" ? "client" : className === "tb-pal-p" ? "personal" : "work";
}

const GEIST = join(process.cwd(), "node_modules/geist/dist/fonts");
const DISPLAY = join(process.cwd(), "app/og/_fonts/HostGrotesk-SemiBold.ttf");

/** The orb of public/icon.svg, painted in a palette: a lit sphere with the agent's cursor. */
export function CardOrb({ size, palette }: { size: number; palette: CardPalette }) {
  const p = PALETTES[palette];
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width={size} height={size}>
      <defs>
        <radialGradient id="violet" cx="0.31" cy="0.91" r="0.58">
          <stop offset="0" stopColor={p.a2} />
          <stop offset="0.45" stopColor={p.a2} stopOpacity="0.6" />
          <stop offset="1" stopColor={p.a2} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="peach" cx="0.95" cy="0.55" r="0.6">
          <stop offset="0" stopColor={p.a3} />
          <stop offset="0.45" stopColor={p.a3} stopOpacity="0.6" />
          <stop offset="1" stopColor={p.a3} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="shade" cx="0.5" cy="0.32" r="0.74">
          <stop offset="0.7" stopColor={p.shade} stopOpacity="0" />
          <stop offset="1" stopColor={p.shade} stopOpacity="0.8" />
        </radialGradient>
        <radialGradient id="light" cx="0.3" cy="0.24" r="1.033">
          <stop offset="0" stopColor="#fff" stopOpacity="0.96" />
          <stop offset="0.13" stopColor="#fff" stopOpacity="0.5" />
          <stop offset="0.44" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="32" r="30" fill={p.a} />
      <circle cx="32" cy="32" r="30" fill="url(#violet)" />
      <circle cx="32" cy="32" r="30" fill="url(#peach)" />
      <circle cx="32" cy="32" r="30" fill="url(#shade)" />
      <circle cx="32" cy="32" r="30" fill="url(#light)" />
      <path transform="translate(23.9 23.1) scale(0.81)" d="M2 2l5.2 16.5 3.1-6.6 6.9-2.6L2 2Z" fill="#fff" stroke="rgba(10,6,32,.35)" strokeWidth=".6" strokeLinejoin="round" />
    </svg>
  );
}

/** The wordmark: "turn" in the display face and the o as a globe, placed as app/brand.css places it (tb-wm). */
function CardWordmark({ size }: { size: number }) {
  const r = 42.5;
  return (
    <div style={{ display: "flex", alignItems: "flex-start", fontFamily: "Host Grotesk", fontWeight: 600, fontSize: size, lineHeight: 1, letterSpacing: "-0.05em", color: INK }}>
      <span>turn</span>
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="-50 -50 100 100" width={size * 0.526} height={size * 0.526} fill="none" stroke={INK} style={{ marginTop: size * 0.339, marginLeft: size * 0.025 }}>
        <circle r={r} strokeWidth="15" />
        <path d={`M-${r} 0H${r}`} strokeWidth="8" />
        <path d={`M0-${r}A${(r * 0.5).toFixed(2)} ${r} 0 0 1 0 ${r}`} strokeWidth="8" />
        <path d={`M0-${r}A${(r * 0.5).toFixed(2)} ${r} 0 0 0 0 ${r}`} strokeWidth="8" />
      </svg>
    </div>
  );
}

export async function blogCard({
  headline,
  kicker,
  stat,
  foot,
  palette = "work",
}: {
  headline: string;
  /** The mono word after the wordmark: what the card stands for. */
  kicker: string;
  stat?: { value: string; label: string };
  foot: ReactNode;
  palette?: CardPalette;
}) {
  const [regular, mono, display] = await Promise.all([readFile(join(GEIST, "geist-sans/Geist-Regular.ttf")), readFile(join(GEIST, "geist-mono/GeistMono-Regular.ttf")), readFile(DISPLAY)]);
  const p = PALETTES[palette];
  // A long title steps down in size.
  const size = headline.length > 70 ? 50 : headline.length > 40 ? 60 : 72;
  const statSize = stat ? (stat.value.length > 6 ? 70 : stat.value.length > 4 ? 88 : 112) : 0;

  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: PAGE, color: INK, fontFamily: "Geist" }}>
      <div style={{ position: "absolute", left: 0, top: 0, width: 1200, height: 630, backgroundImage: `radial-gradient(circle at 82% 18%, rgba(${p.rgb[0]}, 0.4) 0%, rgba(${p.rgb[0]}, 0) 46%)` }} />
      <div style={{ position: "absolute", left: 0, top: 0, width: 1200, height: 630, backgroundImage: `radial-gradient(circle at 12% 92%, rgba(${p.rgb[1]}, 0.3) 0%, rgba(${p.rgb[1]}, 0) 44%)` }} />
      <div style={{ position: "absolute", left: 0, top: 0, width: 1200, height: 630, backgroundImage: `radial-gradient(circle at 62% 108%, rgba(${p.rgb[2]}, 0.22) 0%, rgba(${p.rgb[2]}, 0) 40%)` }} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", flexGrow: 1, padding: "60px 72px 56px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <CardOrb size={60} palette={palette} />
          <CardWordmark size={52} />
          <div style={{ display: "flex", marginLeft: 8, padding: "8px 16px", borderRadius: 999, background: "rgba(242, 240, 250, 0.07)", fontFamily: "Geist Mono", fontSize: 22, color: MUTED }}>{kicker}</div>
        </div>
        <div style={{ display: "flex", gap: 56, alignItems: "flex-end" }}>
          {/* The tracking stops at -0.02em: the face has no kerning for a hyphen, and this renderer
              lays a span out as a box of its own, so the hyphen of a package name cannot get the
              margin it has on the site (tb-hy in app/brand.css). */}
          <div style={{ display: "flex", flexGrow: 1, flexBasis: 0, fontFamily: "Host Grotesk", fontWeight: 600, fontSize: size, lineHeight: 1.04, letterSpacing: "-0.02em", textWrap: "balance" }}>{headline}</div>
          {stat ? (
            <div style={{ display: "flex", flexDirection: "column", width: 330 }}>
              <div style={{ display: "flex", fontFamily: "Host Grotesk", fontWeight: 600, fontSize: statSize, whiteSpace: "nowrap", lineHeight: 0.9, letterSpacing: "-0.05em", color: p.at }}>{stat.value}</div>
              <div style={{ display: "flex", marginTop: 14, fontSize: 22, lineHeight: 1.3, color: MUTED }}>{stat.label}</div>
            </div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 28, paddingTop: 22, borderTop: `1px solid ${LINE}`, fontFamily: "Geist Mono", fontSize: 22, color: MUTED }}>{foot}</div>
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
      fonts: [
        { name: "Geist", data: regular, weight: 400, style: "normal" },
        { name: "Geist Mono", data: mono, weight: 400, style: "normal" },
        { name: "Host Grotesk", data: display, weight: 600, style: "normal" },
      ],
    },
  );
}
