import { notFound } from "next/navigation";
import { blogCard, cardPalette, NIGHT_INK } from "@/components/og/card";
import { postPalette } from "@/components/blog/tags";
import { releaseDate } from "@/components/releases/data";
import { postPages } from "@/lib/blog";
import { AUTHOR } from "@/lib/blog-frontmatter";

/*
 * The social card of each post (components/og/card.tsx), night as its cover and in the palette of
 * its first tag: the title, the post's headline number (`stat`) when it has one, the tags after
 * the wordmark, and the date and author at the foot. The page routes are catch-alls
 * under two root layouts, so the card is a route of its own instead of an opengraph-image file.
 */

export const revalidate = false;
// Every post's card is built ahead; any other path is a 404.
export const dynamicParams = false;

export function generateStaticParams() {
  return postPages("en").map((page) => ({ slug: page.slugs[1]! }));
}

export async function GET(_req: Request, { params }: RouteContext<"/og/blog/[slug]/card.png">) {
  const { slug } = await params;
  const page = postPages("en").find((post) => post.slugs[1] === slug);
  if (!page) notFound();
  const { title, date, stat, tags } = page.data;
  return blogCard({
    headline: title,
    kicker: tags.join(" · "),
    palette: cardPalette(postPalette(tags)),
    night: true,
    stat,
    // The renderer treats a fragment as one child, so the two parts are passed as a list to keep
    // the gap of the foot between them.
    foot: [
      <span key="date">{releaseDate(date)}</span>,
      <span key="author" style={{ color: NIGHT_INK }}>
        {AUTHOR.name}
      </span>,
    ],
  });
}
