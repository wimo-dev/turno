import "@/app/blog.css";
import "@/app/blog-figures.css";
import type { TOCItemType } from "fumadocs-core/toc";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { newsreader } from "@/components/blog/font";
import { EVIDENCE_ID, PostEnd, PostHeader } from "@/components/blog/post-parts";
import { blogMDXComponents } from "@/components/blog/prose";
import { Thread, type ThreadItem } from "@/components/blog/thread";
import { fallbackNote, pageMetadata, sourceUrl } from "@/components/routes/docs-page";
import { HomeLayoutView } from "@/components/routes/layouts";
import { INDEX_CARD, isPostPage, type PostPage, postCard, postJsonLd } from "@/lib/blog";
import { AUTHOR, lastChange, TAGS } from "@/lib/blog-frontmatter";
import { i18n } from "@/lib/i18n";
import { localePath } from "@/lib/layout.shared";
import { type SourcePage, source } from "@/lib/source";

/*
 * The blog's own pages: the site's header over a reading layout of three zones (the thread's
 * rail, the text column and a free margin), set in a serif for reading with Geist for headings,
 * labels and code. The content comes from content/blog through the same loader as the docs, so
 * search, llms.txt and the Markdown twins keep the posts. Styles: app/blog.css.
 */

export function BlogLayoutView({ lang, children }: { lang: string; children: ReactNode }) {
  return (
    <HomeLayoutView lang={lang}>
      <div className={`b-root ${newsreader.variable}`}>{children}</div>
    </HomeLayoutView>
  );
}

/** A page of content/blog by its full slugs (["blog", ...]): the list of posts, or a post. */
export function BlogPageView({ lang, slugs }: { lang: string; slugs: string[] }) {
  const page = source.getPage(slugs, lang);
  if (!page) notFound();
  const fallback = fallbackNote(page, lang, slugs);
  // The English text of a fallback page says so to screen readers and translators.
  const contentLang = fallback ? i18n.defaultLanguage : undefined;
  const MDX = page.data.body;
  const components = blogMDXComponents(page, lang);

  if (!isPostPage(page)) {
    return (
      <div className="b-index b-grid">
        <header className="b-index-head">
          {fallback ? <p className="b-fallback">{fallback}</p> : null}
          <h1 className="b-index-title">{page.data.title}</h1>
        </header>
        <div className="b-index-body" lang={contentLang}>
          <MDX components={components} />
        </div>
      </div>
    );
  }

  const githubSource = sourceUrl(page);
  return (
    <article className="b-post b-grid">
      {/* A row of its own above the header and the rail, so both still start level under it. */}
      {fallback ? <p className="b-fallback">{fallback}</p> : null}
      {/* After the note, the header comes first in reading and tab order; the grid puts the rail beside it. */}
      <PostHeader page={page} lang={lang} contentLang={contentLang} sourceUrl={githubSource} />
      <aside className="b-rail">
        <Thread items={threadItems(page.data.toc)} back={{ href: localePath(lang, "/blog"), label: "Blog" }} />
      </aside>
      <div className="b-prose" lang={contentLang}>
        <MDX components={components} />
      </div>
      <PostEnd page={page} lang={lang} sourceUrl={githubSource} />
      <script
        type="application/ld+json"
        // Escaped so a title cannot close the script tag.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(postJsonLd(page)).replace(/</g, "\\u003c") }}
      />
    </article>
  );
}

/** The sections and their parts on the thread, then the evidence at the end of every post. */
function threadItems(toc: TOCItemType[]): ThreadItem[] {
  return [
    ...toc.filter((item) => item.depth === 2 || item.depth === 3).map((item) => ({ id: item.url.slice(1), title: item.title, depth: item.depth })),
    { id: EVIDENCE_ID, title: "Evidence", depth: 2 },
  ];
}

export function blogMetadata(lang: string, slugs: string[]): Metadata {
  const page = source.getPage(slugs, lang);
  if (!page) notFound();
  return { ...pageMetadata(lang, slugs), ...(isPostPage(page) ? postSocial(page) : indexSocial(page)) };
}

/**
 * The list of posts' own social card, description and address in place of the home page's.
 * The title is left out so it keeps the page title ("Blog · turno") that Next gives it.
 */
function indexSocial(page: SourcePage): Metadata {
  const images = [{ url: INDEX_CARD, width: 1200, height: 630, alt: page.data.description ?? page.data.title }];
  return {
    openGraph: { siteName: "turno", type: "website", description: page.data.description, url: page.url, images },
    twitter: { card: "summary_large_image", description: page.data.description, images },
  };
}

/** A post's own social card and article fields; Next replaces openGraph and twitter as a whole, so the site's are repeated. */
function postSocial(page: PostPage): Metadata {
  const images = [{ url: postCard(page), width: 1200, height: 630, alt: page.data.title }];
  return {
    authors: [{ name: AUTHOR.name, url: AUTHOR.url }],
    openGraph: {
      siteName: "turno",
      type: "article",
      title: page.data.title,
      description: page.data.description,
      url: page.url,
      images,
      publishedTime: page.data.date,
      modifiedTime: lastChange(page.data) ?? page.data.date,
      authors: [AUTHOR.url],
      tags: page.data.tags.map((tag) => TAGS[tag]),
    },
    twitter: { card: "summary_large_image", title: page.data.title, description: page.data.description, images },
  };
}
