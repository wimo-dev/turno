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
 * opengraph-image file. The colors are the site's dark theme (app/global.css).
 */

export const revalidate = false;
// Every post's card is built ahead; any other path is a 404.
export const dynamicParams = false;

export function generateStaticParams() {
  return postPages("en").map((page) => ({ slug: page.slugs[1]! }));
}

const FONTS = join(process.cwd(), "node_modules/geist/dist/fonts/geist-sans");

export async function GET(_req: Request, { params }: RouteContext<"/og/blog/[slug]/card.png">) {
  const { slug } = await params;
  const page = postPages("en").find((post) => post.slugs[1] === slug);
  if (!page) notFound();
  const [regular, semibold] = await Promise.all([readFile(join(FONTS, "Geist-Regular.ttf")), readFile(join(FONTS, "Geist-SemiBold.ttf"))]);

  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: "72px 80px",
        background: "#07080a",
        color: "#f1f2f4",
        fontFamily: "Geist",
      }}
    >
      <div style={{ display: "flex", fontSize: 30, color: "#4c7dff" }}>turno blog</div>
      <div style={{ display: "flex", fontSize: page.data.title.length > 60 ? 60 : 72, fontWeight: 600, lineHeight: 1.1, letterSpacing: "-0.02em" }}>
        {page.data.title}
      </div>
      <div style={{ display: "flex", gap: 24, fontSize: 28, color: "#9da3ae" }}>
        <span>{releaseDate(page.data.date)}</span>
        <span>{AUTHOR.name}</span>
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
      fonts: [
        { name: "Geist", data: regular, weight: 400, style: "normal" },
        { name: "Geist", data: semibold, weight: 600, style: "normal" },
      ],
    },
  );
}
