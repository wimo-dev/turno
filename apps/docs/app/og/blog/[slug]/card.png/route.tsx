import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { notFound } from "next/navigation";
import { ImageResponse } from "next/og";
import { releaseDate } from "@/components/releases/data";
import { postPages } from "@/lib/blog";
import { AUTHOR } from "@/lib/blog-frontmatter";

/*
 * The social card of each post, 1200x630, made when the site is built: the page routes are
 * catch-alls under two root layouts, so the card is a route of its own instead of an
 * opengraph-image file. It is the blog's page in small: the paper and ink of the site's light
 * theme (app/global.css), the blue thread down the left edge with a knot where the post hangs,
 * the title in Geist, and the post's headline number (`stat`) on the right when it has one.
 * Geist only: the reading serif is a web font of the blog's pages, not a file at build time.
 */

const PAPER = "#ffffff";
const INK = "#0b0c0f";
const DIM = "#565b66";
const LINE = "#e2e3e7";
const BLUE = "#2457f5";

export const revalidate = false;
// Every post's card is built ahead; any other path is a 404.
export const dynamicParams = false;

export function generateStaticParams() {
  return postPages("en").map((page) => ({ slug: page.slugs[1]! }));
}

const FONTS = join(process.cwd(), "node_modules/geist/dist/fonts");

export async function GET(_req: Request, { params }: RouteContext<"/og/blog/[slug]/card.png">) {
  const { slug } = await params;
  const page = postPages("en").find((post) => post.slugs[1] === slug);
  if (!page) notFound();
  const [regular, semibold, mono] = await Promise.all([
    readFile(join(FONTS, "geist-sans/Geist-Regular.ttf")),
    readFile(join(FONTS, "geist-sans/Geist-SemiBold.ttf")),
    readFile(join(FONTS, "geist-mono/GeistMono-Regular.ttf")),
  ]);
  const { title, date, stat } = page.data;
  // A long title steps down so it stays within four lines beside a stat.
  const size = title.length > 70 ? 56 : title.length > 40 ? 64 : 76;

  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: PAPER, color: INK, fontFamily: "Geist" }}>
      <div style={{ position: "absolute", left: 79, top: 0, bottom: 0, width: 2, background: BLUE }} />
      <div style={{ position: "absolute", left: 72, top: 74, width: 16, height: 16, background: BLUE }} />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", flexGrow: 1, padding: "64px 72px 64px 128px" }}>
        <div style={{ display: "flex", fontFamily: "Geist Mono", fontSize: 22, letterSpacing: "0.14em", color: INK }}>TURNO BLOG</div>
        <div style={{ display: "flex", gap: 56, alignItems: "flex-end" }}>
          <div style={{ display: "flex", flexGrow: 1, flexBasis: 0, fontSize: size, fontWeight: 600, lineHeight: 1.08, letterSpacing: "-0.025em", textWrap: "balance" }}>{title}</div>
          {stat ? (
            <div style={{ display: "flex", flexDirection: "column", width: 300, paddingTop: 20, borderTop: `2px solid ${INK}` }}>
              <div style={{ display: "flex", fontFamily: "Geist Mono", fontSize: stat.value.length > 5 ? 80 : 104, lineHeight: 1, letterSpacing: "-0.04em", color: BLUE }}>{stat.value}</div>
              <div style={{ display: "flex", marginTop: 16, fontSize: 22, lineHeight: 1.3, color: DIM }}>{stat.label}</div>
            </div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 28, paddingTop: 24, borderTop: `1px solid ${LINE}`, fontFamily: "Geist Mono", fontSize: 22, letterSpacing: "0.08em", color: DIM }}>
          <span>{releaseDate(date).toUpperCase()}</span>
          <span style={{ color: INK }}>{AUTHOR.name.toUpperCase()}</span>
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
