import { AUTHOR, lastChange, TAGS } from "@/lib/blog-frontmatter";
import { postPages } from "@/lib/blog";
import { SITE } from "@/lib/layout.shared";
import { PRODUCTS, type Product } from "@/lib/release-frontmatter";
import { releasePages } from "@/lib/releases";

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

interface Entry {
  url: string;
  title: string;
  summary: string;
  /** YYYY-MM-DD: the day the entry last changed. */
  updated: string;
  /** YYYY-MM-DD: the day it first came out, when that is worth saying apart from `updated`. */
  published?: string;
  /** One Atom category per tag: the tag as written in the frontmatter, and its name. */
  categories?: { term: string; label: string }[];
}

/** An Atom feed of pages of this site, from `home` (the page that lists them), newest entry first. */
function atomFeed({ home, title, author, since, entries }: { home: string; title: string; author: string; since: string; entries: Entry[] }): Response {
  // A feed's own date is its newest entry's, so it stays the same until an entry is added or changed.
  const updated = `${entries.map((entry) => entry.updated).sort().at(-1) ?? since}T00:00:00Z`;
  const lines = entries.map((entry) =>
    [
      "  <entry>",
      `    <id>${SITE}${entry.url}</id>`,
      `    <title>${escape(entry.title)}</title>`,
      `    <link rel="alternate" type="text/html" href="${SITE}${entry.url}"/>`,
      ...(entry.published ? [`    <published>${entry.published}T00:00:00Z</published>`] : []),
      `    <updated>${entry.updated}T00:00:00Z</updated>`,
      `    <summary>${escape(entry.summary)}</summary>`,
      ...(entry.categories ?? []).map(({ term, label }) => `    <category term="${escape(term)}" label="${escape(label)}"/>`),
      "  </entry>",
    ].join("\n"),
  );
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${SITE}${home}</id>
  <title>${escape(title)}</title>
  <link rel="alternate" type="text/html" href="${SITE}${home}"/>
  <link rel="self" type="application/atom+xml" href="${SITE}${home}/feed.xml"/>
  <author><name>${escape(author)}</name></author>
  <updated>${updated}</updated>
${lines.map((entry) => `${entry}\n`).join("")}</feed>
`;
  return new Response(xml, { headers: { "Content-Type": "application/atom+xml; charset=utf-8" } });
}

/**
 * The Atom feed of the release pages, of one product or of both (the feed.xml routes under app/(en)/releases).
 * Built from the same frontmatter as the lists, so it never needs an edit of its own.
 */
export function releaseFeed(product?: Product): Response {
  return atomFeed({
    home: product ? `/releases/${product}` : "/releases",
    title: product ? `${PRODUCTS[product].name} releases` : "turno and turno-browser releases",
    author: "turno",
    since: "2026-11-16",
    entries: releasePages("en", product).map((page) => ({
      url: page.url,
      title: page.data.title,
      summary: page.data.description ?? "",
      updated: page.data.date,
    })),
  });
}

/** The Atom feed of the blog (app/(en)/blog/feed.xml), from the posts' frontmatter. English only. */
export function blogFeed(): Response {
  return atomFeed({
    home: "/blog",
    title: "turno blog",
    author: AUTHOR.name,
    // The day the blog opened, the feed's date while it has no post.
    since: "2026-11-29",
    entries: postPages("en").map((page) => ({
      url: page.url,
      title: page.data.title,
      summary: page.data.description ?? "",
      published: page.data.date,
      updated: lastChange(page.data) ?? page.data.date,
      categories: page.data.tags.map((tag) => ({ term: tag, label: TAGS[tag] })),
    })),
  });
}

/** The Atom feed a page offers: a product's releases, both products' on /releases, or the blog. English only. */
export function feedOf(url: string, lang: string): { href: string; title: string } | undefined {
  // English URLs have no prefix; another language's start with it (/es/releases).
  const path = url.startsWith(`/${lang}/`) ? url.slice(lang.length + 1) : url;
  for (const product of Object.keys(PRODUCTS) as Product[]) {
    if (path === `/releases/${product}` || path.startsWith(`/releases/${product}/`)) {
      return { href: `/releases/${product}/feed.xml`, title: `${PRODUCTS[product].name} releases` };
    }
  }
  if (path === "/blog" || path.startsWith("/blog/")) return { href: "/blog/feed.xml", title: "turno blog" };
  return path === "/releases" ? { href: "/releases/feed.xml", title: "turno and turno-browser releases" } : undefined;
}
