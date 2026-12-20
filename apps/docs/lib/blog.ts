import { AUTHOR, lastChange, type PostFrontmatter } from "@/lib/blog-frontmatter";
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

/** The social card of the list of posts (app/og/blog/card.png), shared by its translations. */
export const INDEX_CARD = "/og/blog/card.png";

/** The schema.org BlogPosting of a post, for search engines and other readers of the page. */
export function postJsonLd(page: PostPage) {
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: page.data.title,
    description: page.data.description,
    datePublished: page.data.date,
    dateModified: lastChange(page.data) ?? page.data.date,
    author: { "@type": "Person", name: AUTHOR.name, url: AUTHOR.url },
    url: `${SITE}${page.url}`,
    image: `${SITE}${postCard(page)}`,
  };
}

/**
 * Up to two other posts to read next: those that share the post's first tag, nearest in date
 * first, then the newest of the rest.
 */
export function relatedPosts(page: PostPage, lang: string): PostPage[] {
  const others = postPages(lang).filter((post) => post.url !== page.url);
  const day = (post: PostPage) => Date.parse(post.data.date);
  const near = (a: PostPage, b: PostPage) => Math.abs(day(a) - day(page)) - Math.abs(day(b) - day(page));
  const tag = page.data.tags[0];
  const same = others.filter((post) => post.data.tags[0] === tag).sort(near);
  return [...same, ...others.filter((post) => !same.includes(post))].slice(0, 2);
}
