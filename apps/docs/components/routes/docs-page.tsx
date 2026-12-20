import { DocsBody, DocsDescription, DocsPage, DocsTitle, MarkdownCopyButton } from "fumadocs-ui/layouts/docs/page";
import { TOCPopover, TOCProvider } from "fumadocs-ui/layouts/docs/page/slots/toc";
import { createRelativeLink } from "fumadocs-ui/mdx";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ComponentProps } from "react";
import { Orb } from "@/components/brand/orb";
import { DocsToc } from "@/components/docs/docs-toc";
import { accentLast, step } from "@/components/docs/head-parts";
import { PageFooter } from "@/components/docs/page-footer";
import { getMDXComponents } from "@/components/mdx";
import { ContributorsBlock } from "@/components/releases/contributors";
import { ReleaseHead } from "@/components/releases/release-head";
import { ReleaseList } from "@/components/releases/release-list";
import { releaseText } from "@/components/releases/text";
import { type PageLinks, pageTitle, withLinks } from "@/components/routes/metadata";
import { isDocsHome, placeOf } from "@/lib/areas";
import { feedOf } from "@/lib/feed";
import { i18n } from "@/lib/i18n";
import { localePath, REPO } from "@/lib/layout.shared";
import { productOf, withoutPrefix } from "@/lib/products";
import { PRODUCTS } from "@/lib/release-frontmatter";
import { releaseNotes } from "@/lib/release-notes";
import { isReleasePage, latestReleases, releaseContributors, releaseNeighbors } from "@/lib/releases";
import { type SourcePage, source } from "@/lib/source";
import { Upgrade } from "@/components/releases/upgrade";

const TEXT: Record<string, { source: string; feed: string; edit: string }> = {
  en: { source: "View source", feed: "Feed", edit: "Edit this page on GitHub" },
  es: { source: "Ver el código fuente", feed: "Feed", edit: "Editar esta página en GitHub" },
};

/** The site's rail in place of Fumadocs' table of contents; its popover and provider stay. */
const TOC_SLOTS = { provider: TOCProvider, main: DocsToc, popover: TOCPopover };

const FALLBACK: Record<string, string> = {
  es: "Esta página todavía no está traducida, así que la ves en inglés.",
};

/**
 * The note over a page of another language that is the English page standing in for a missing
 * translation: the loader gives every language the English files it does not have, as the same
 * objects. None on a translated page. The blog's views say it too (components/routes/blog.tsx).
 */
export function fallbackNote(page: SourcePage, lang: string, slugs: string[]): string | undefined {
  return isFallback(page, lang, slugs) ? FALLBACK[lang] : undefined;
}

/** Whether the page of another language is the English page standing in for a missing translation. */
function isFallback(page: SourcePage, lang: string, slugs: string[]): boolean {
  return lang !== i18n.defaultLanguage && source.getPage(slugs, i18n.defaultLanguage)?.data === page.data;
}

/** The page's file on GitHub: `page.path` names the English file even for a translation. */
export function sourceUrl(page: SourcePage): string {
  return `${REPO}/blob/main/apps/docs/content/${encodeURI(sourceFile(page))}`;
}

/** GitHub's editor for the page's file. */
function editUrl(page: SourcePage): string {
  return `${REPO}/edit/main/apps/docs/content/${encodeURI(sourceFile(page))}`;
}

function sourceFile(page: SourcePage): string {
  const marker = "/content/";
  const at = page.absolutePath?.lastIndexOf(marker) ?? -1;
  return at === -1 ? page.path : page.absolutePath!.slice(at + marker.length);
}

/**
 * A page of the content folder, by its full slugs: the docs route passes ["docs", ...] and the
 * releases route ["releases", ...]. A version's page takes the release head (components/releases/
 * release-head.tsx) and ends with the people who made it; the three lists of releases run across
 * the rail's column. The blog has views of its own (components/routes/blog.tsx).
 */
export async function DocsPageView({ lang, slugs }: { lang: string; slugs: string[] }) {
  const page = source.getPage(slugs, lang);
  if (!page) notFound();

  const t = TEXT[lang] ?? TEXT.en!;
  const fallback = fallbackNote(page, lang, slugs);
  // The English text of a fallback page says so to screen readers and translators.
  const contentLang = fallback ? i18n.defaultLanguage : undefined;
  const place = placeOf(source.getPageTree(lang), lang, page.url);
  const MDX = page.data.body;
  const release = isReleasePage(page) ? page : undefined;
  // The three lists of releases (the pages under /releases that are not a version) offer their
  // feed next to the other page actions, and take the whole width.
  const releaseList = !release && page.slugs[0] === "releases";
  const feed = release ? undefined : feedOf(page.url, lang);
  const version = release ? undefined : versionChip(lang, page.url);
  // The home of a docs area: a bigger head with the orb, the page across the rail's column, no
  // table of contents (isDocsHome in lib/areas.ts says which pages these are).
  const home = !release && isDocsHome(lang, page.url);
  const wide = home || releaseList;
  const notes = release ? await releaseNotes(release) : undefined;
  const people = release ? releaseContributors(release) : undefined;
  const neighbors = release ? releaseNeighbors(release, lang) : undefined;
  const rt = releaseText(lang);
  const toc = people ? [...page.data.toc, { title: rt.contributorsToc, url: "#contributors", depth: 2 }] : page.data.toc;

  const actions = (
    <>
      <MarkdownCopyButton markdownUrl={`${page.url}.md`} className="tb-ch d-action" />
      <a href={sourceUrl(page)} rel="noreferrer noopener" target="_blank" className="tb-ch d-action">
        {t.source}
      </a>
      {feed ? (
        <a href={feed.href} type="application/atom+xml" className="tb-ch d-action">
          {t.feed}
        </a>
      ) : null}
    </>
  );

  return (
    <DocsPage
      toc={toc}
      full={page.data.full}
      breadcrumb={{ enabled: false }}
      tableOfContent={{ enabled: !wide && !page.data.full }}
      tableOfContentPopover={{ enabled: wide ? false : undefined }}
      data-home={home ? "" : undefined}
      data-wide={wide ? "" : undefined}
      data-release={release ? "" : undefined}
      slots={{ footer: PageFooter, toc: TOC_SLOTS }}
      footer={{
        // A version's page steps to the versions around it by semver, not by the sidebar.
        items: neighbors
          ? {
              previous: neighbors.older ? { name: neighbors.older.data.version, url: neighbors.older.url } : undefined,
              next: neighbors.newer ? { name: neighbors.newer.data.version, url: neighbors.newer.url } : undefined,
            }
          : undefined,
        // A release page is a record of what shipped: it is never edited, so it offers no editor.
        children: release ? undefined : (
          <a href={editUrl(page)} rel="noreferrer noopener" target="_blank" className="d-edit">
            {t.edit}
          </a>
        ),
      }}
    >
      {/* The reading progress (tb-prog, app/brand.css): decoration, so assistive tech skips it. */}
      <div aria-hidden className="tb-prog" />
      {release && notes ? (
        <ReleaseHead page={release} lang={lang} notes={notes} fallback={fallback} contentLang={contentLang} actions={actions} />
      ) : (
        <header className={home ? "d-head d-head-home" : "d-head"}>
          {fallback ? <p className="d-fallback">{fallback}</p> : null}
          <div className="d-head-top">
            <div>
              {place ? (
                <p className="d-crumb tb-in" style={step(0)}>
                  <Link href={place.area.href} aria-current={place.area.href === page.url ? "page" : undefined}>
                    {place.area.name}
                  </Link>
                  {place.groups.map((group) => (
                    <span key={group}>
                      <span aria-hidden className="d-crumb-sep">
                        /
                      </span>
                      {group}
                    </span>
                  ))}
                  {/* The page itself closes the trail on screen; its heading says it right after. The
                      index of a section is the section itself, so its name is not said twice. */}
                  {place.area.href === page.url || (place.groups.at(-1) ?? place.area.name) === page.data.title ? null : (
                    <span aria-hidden>
                      <span className="d-crumb-sep">/</span>
                      <span className="d-crumb-here">{page.data.title}</span>
                    </span>
                  )}
                </p>
              ) : null}
              <DocsTitle lang={contentLang} className="d-title tb-in" style={step(1)} data-long={page.data.title.length > 18 ? "" : undefined}>
                {accentLast(page.data.title)}
              </DocsTitle>
              <DocsDescription lang={contentLang} className="d-lead tb-in" style={step(2)}>
                {page.data.description}
              </DocsDescription>
            </div>
            {home ? (
              // The orb of the docs home in its halo, with the dial and the agent's cursor.
              <div aria-hidden className="d-head-orb tb-in" style={step(2)}>
                <Orb size="l" dial cursor />
              </div>
            ) : null}
          </div>
          <div className="d-chips tb-in" style={step(3)}>
            {version ? (
              <span className="tb-ch">
                <b>npm</b>
                {version}
              </span>
            ) : null}
            {actions}
          </div>
        </header>
      )}
      <DocsBody lang={contentLang}>
        <MDX
          components={getMDXComponents({
            a: createRelativeLink(source, page),
            // The lists link the pages of the reader's language.
            ReleaseList: (props: ComponentProps<typeof ReleaseList>) => <ReleaseList {...props} lang={lang} />,
            // The upgrade steps speak the reader's language around the release's own text.
            Upgrade: (props: ComponentProps<typeof Upgrade>) => <Upgrade {...props} lang={lang} />,
          })}
        />
      </DocsBody>
      {release && people ? (
        <ContributorsBlock data={people} name={PRODUCTS[release.data.product].name} version={release.data.version} lang={lang} />
      ) : null}
    </DocsPage>
  );
}

/** The package and the newest version of the tool a docs page is about, for the first chip. */
function versionChip(lang: string, url: string): string | undefined {
  const product = productOf(withoutPrefix(url, localePath(lang, ""))) === "browser" ? "browser" : "cli";
  const latest = latestReleases(lang)[product];
  return latest ? `${PRODUCTS[product].package} ${latest.version}` : undefined;
}

/** The slugs of one language under one section ("docs", "releases" or "blog"), for generateStaticParams. */
export function pageParams(lang: string, section: string) {
  return source
    .generateParams()
    .filter((p) => p.lang === lang && p.slug[0] === section)
    .map((p) => ({ slug: p.slug.slice(1) }));
}

/**
 * The canonical and language links of a page of the content folder. A page with its own text in
 * its language is canonical at its own address. A fallback page (the English text under /es) is
 * the same content as the English page, so it points there and is left out of the language links.
 * Only the languages that have their own version of the page are linked to each other, with
 * English as the default.
 */
function pageLinks(lang: string, slugs: string[]): PageLinks {
  const page = source.getPage(slugs, lang);
  if (!page) notFound();
  const english = source.getPage(slugs, i18n.defaultLanguage);
  if (english && isFallback(page, lang, slugs)) return { canonical: english.url };
  const versions = i18n.languages.flatMap((code) => {
    const version = source.getPage(slugs, code);
    // A language without its own file gets the English page as the same object: not a version.
    return version && (code === i18n.defaultLanguage || version.data !== english?.data) ? [version] : [];
  });
  if (versions.length < 2) return { canonical: page.url };
  const languages: Record<string, string> = Object.fromEntries(versions.map((version) => [version.locale ?? i18n.defaultLanguage, version.url]));
  if (english) languages["x-default"] = english.url;
  return { canonical: page.url, languages };
}

/**
 * A content page's metadata with its canonical link, language links and og:url set last. The blog's
 * routes wrap the blog's metadata in it too, so the social fields of a post cannot point a fallback
 * page anywhere but its canonical address.
 */
export function withPageLinks(metadata: Metadata, lang: string, slugs: string[]): Metadata {
  return withLinks(metadata, lang, pageLinks(lang, slugs));
}

export function pageMetadata(lang: string, slugs: string[]): Metadata {
  const page = source.getPage(slugs, lang);
  if (!page) notFound();
  const feed = feedOf(page.url, lang);
  return withPageLinks(
    {
      title: pageTitle(page.data.title, withoutPrefix(page.url, localePath(lang, ""))),
      description: page.data.description,
      alternates: {
        types: {
          "text/markdown": `${page.url}.md`,
          ...(feed ? { "application/atom+xml": [{ url: feed.href, title: feed.title }] } : {}),
        },
      },
    },
    lang,
    slugs,
  );
}
