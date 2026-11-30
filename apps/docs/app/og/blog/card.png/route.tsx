import { notFound } from "next/navigation";
import { blogCard, CardMark, INK } from "@/components/blog/card";
import { SITE } from "@/lib/layout.shared";
import { source } from "@/lib/source";

/*
 * The social card of the list of posts (/blog and /es/blog), in the same frame as a post's card
 * (components/blog/card.tsx): the blog's one-line description as the headline, and the site's
 * mark with the blog's address at the foot. No number and no date: it stands for every post.
 */

export const revalidate = false;

export async function GET() {
  // The English list: the Spanish one shows the same text until it has a translation.
  const page = source.getPage(["blog"], "en");
  if (!page) notFound();
  return blogCard({
    headline: page.data.description ?? page.data.title,
    foot: (
      <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
        <CardMark height={28} />
        <span style={{ color: INK }}>{`${new URL(SITE).host}/blog`.toUpperCase()}</span>
      </div>
    ),
  });
}
