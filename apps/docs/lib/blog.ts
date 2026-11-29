import { AUTHOR, type PostFrontmatter } from "@/lib/blog-frontmatter";
import { SITE } from "@/lib/layout.shared";
import { type SourcePage, source } from "@/lib/source";

/*
 * The posts of content/blog, read from their frontmatter: the list, the feed, the facts under
 * each title and the posts named on a release page all come from here, so a new post is one new
 * file. How to write one: docs/BLOG.md.
 */

export type PostPage = SourcePage & { data: SourcePage["data"] & PostFrontmatter };

export function isPostPage(page: SourcePage): page is PostPage {
  return page.slugs[0] === "blog" && page.data.tags !== undefined && page.data.date !== undefined;
}

/** Newest first by the day it was published; on the same day, by title. */
function newestFirst(a: PostPage, b: PostPage): number {
  return b.data.date.localeCompare(a.data.date) || a.data.title.localeCompare(b.data.title);
}

/** Every post of one language, newest first. */
export function postPages(lang: string): PostPage[] {
  return source.getPages(lang).filter(isPostPage).sort(newestFirst);
}

/** The posts that name a release (`turno-browser@0.12.1`) in their `releases`, newest first. */
export function postsOfRelease(tag: string, lang: string): PostPage[] {
  return postPages(lang).filter((page) => page.data.releases?.includes(tag));
}

/** The social card of a post (app/og/blog/[slug]/card.png), one per post, shared by its translations. */
export function postCard(page: PostPage): string {
  return `/og/blog/${page.slugs[1]}/card.png`;
}

/** The schema.org BlogPosting of a post, for search engines and other readers of the page. */
export function postJsonLd(page: PostPage) {
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: page.data.title,
    description: page.data.description,
    datePublished: page.data.date,
    dateModified: page.data.updated ?? page.data.date,
    author: { "@type": "Person", name: AUTHOR.name, url: AUTHOR.url },
    url: `${SITE}${page.url}`,
    image: `${SITE}${postCard(page)}`,
  };
}
