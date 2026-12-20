import "@/app/blog.css";
import "@/app/blog-figures.css";
import type { TOCItemType } from "fumadocs-core/toc";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { step } from "@/components/docs/head-parts";
import { NumberBox, PostCover, PostEnd, PostHeader, SOURCES_ID } from "@/components/blog/post-parts";
import { PostActions } from "@/components/blog/post-actions";
import { blogMDXComponents } from "@/components/blog/prose";
import { postPalette } from "@/components/blog/tags";
import { blogText } from "@/components/blog/text";
import { Thread, type ThreadItem } from "@/components/blog/thread";
import { fallbackNote, pageMetadata, sourceUrl } from "@/components/routes/docs-page";
import { HomeLayoutView } from "@/components/routes/layouts";
import { INDEX_CARD, isPostPage, type PostPage, postCard, postJsonLd, postPages } from "@/lib/blog";
import { AUTHOR, lastChange, TAGS } from "@/lib/blog-frontmatter";
import { i18n } from "@/lib/i18n";
import { type SourcePage, source } from "@/lib/source";

/*
 * The blog's own pages, as the canvas Blog and Post boards: the site's header over the list of
 * posts, or over a post (its head and cover across the page, then the text beside a rail with
 * its contents and its number, then its end). The text reads in Geist, headings in Instrument
 * Serif. The content comes from content/blog through the same loader as the docs, so search,
 * llms.txt and the Markdown copies keep the posts. Styles: app/blog.css and app/blog-figures.css.
 */

export function BlogLayoutView({ lang, children }: { lang: string; children: ReactNode }) {
  return (
    <HomeLayoutView lang={lang}>
      <div className="b-root">{children}</div>
    </HomeLayoutView>
  );
}

const FEED = "/blog/feed.xml";

/** A page of content/blog by its full slugs (["blog", ...]): the list of posts, or a post. */
export function BlogPageView({ lang, slugs }: { lang: string; slugs: string[] }) {
  const page = source.getPage(slugs, lang);
  if (!page) notFound();
  const fallback = fallbackNote(page, lang, slugs);
  // The English text of a fallback page says so to screen readers and translators.
  const contentLang = fallback ? i18n.defaultLanguage : undefined;
  const MDX = page.data.body;
  const components = blogMDXComponents(page, lang);
  const t = blogText(lang);

  if (!isPostPage(page)) {
    const [notes, build] = t.title;
    const count = postPages(lang).length;
    return (
      <div className="b-index b-wrap">
        {fallback ? <p className="b-fallback">{fallback}</p> : null}
        <header className="b-index-head">
          <div className="b-kick tb-kick tb-in" style={step(0)}>
            <i aria-hidden />
            <span>{t.kick}</span>
            <span className="b-kick-gap" />
            <span className="tb-pill tb-pill-m">{t.posts(count)}</span>
            <a className="tb-pill tb-pill-o tb-pill-m" href={FEED} type="application/atom+xml">
              <svg aria-hidden width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M2 6.2A3.8 3.8 0 0 1 5.8 10M2 2.4A7.6 7.6 0 0 1 9.6 10" />
                <circle cx="2.4" cy="9.6" r=".9" fill="currentColor" stroke="none" />
              </svg>
              {t.feed}
            </a>
          </div>
          <h1 className="b-big tb-in" style={step(1)}>
            {notes}
            <em>{build}</em>
          </h1>
        </header>
        <div className="b-index-body" lang={contentLang}>
          <MDX components={components} />
        </div>
      </div>
    );
  }

  const githubSource = sourceUrl(page);
  return (
    <>
      <div className="tb-prog" aria-hidden />
      <article className={`b-post b-wrap ${postPalette(page.data.tags)}`}>
        {fallback ? <p className="b-fallback">{fallback}</p> : null}
        <PostHeader page={page} lang={lang} contentLang={contentLang} />
        <PostCover page={page} lang={lang} />
        <div className="b-two">
          <div className="b-prose" lang={contentLang}>
            <MDX components={components} />
          </div>
          <aside className="b-rail">
            <Thread items={threadItems(page.data.toc, t.sources)} heading={t.inThisPost} contents={t.contents} />
            <NumberBox page={page} lang={lang} />
            <PostActions url={page.url} source={githubSource} lang={lang} items={["markdown", "source"]} />
          </aside>
        </div>
        <PostEnd page={page} lang={lang} sourceUrl={githubSource} />
        <script
          type="application/ld+json"
          // Escaped so a title cannot close the script tag.
          dangerouslySetInnerHTML={{ __html: JSON.stringify(postJsonLd(page)).replace(/</g, "\\u003c") }}
        />
      </article>
    </>
  );
}

/** The sections and their parts in the rail, then the sources at the end of every post. */
function threadItems(toc: TOCItemType[], sources: string): ThreadItem[] {
  return [
    ...toc.filter((item) => item.depth === 2 || item.depth === 3).map((item) => ({ id: item.url.slice(1), title: item.title, depth: item.depth })),
    { id: SOURCES_ID, title: sources, depth: 2 },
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
