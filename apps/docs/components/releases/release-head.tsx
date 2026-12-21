import { DocsDescription, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import Link from "next/link";
import type { ReactNode } from "react";
import { Orb } from "@/components/brand/orb";
import { accentLast, step } from "@/components/docs/head-parts";
import { postsOfRelease } from "@/lib/blog";
import { localePath } from "@/lib/layout.shared";
import type { ReleaseNotes } from "@/lib/release-notes";
import { PRODUCTS } from "@/lib/release-frontmatter";
import { type ReleasePage, releaseLinkOf, releaseNeighbors, releasePages } from "@/lib/releases";
import { packageLabel, releaseDate, releasedPackage } from "./data";
import { releaseText } from "./text";

/**
 * The head of a version's page, in the docs' page head: the
 * trail (Releases, the product, the version, a way back to the version before), the product with
 * the orb and "Latest" on the newest, the version as the big number, the title of the first
 * highlight under it (the description on a page with none), then the facts as chips: the day,
 * the package on npm, the packages published with it, the GitHub release, the changelog, the
 * posts that name the release and the page's own actions. Everything comes from the frontmatter
 * and the page's text (lib/release-notes.ts).
 */
export function ReleaseHead({
  page,
  lang,
  notes,
  fallback,
  contentLang,
  actions,
}: {
  page: ReleasePage;
  lang: string;
  notes: ReleaseNotes;
  fallback?: string;
  contentLang?: string;
  actions: ReactNode;
}) {
  const t = releaseText(lang);
  const { product, version, date } = page.data;
  const name = PRODUCTS[product].name;
  const pkg = releasedPackage(`${PRODUCTS[product].package}@${version}`);
  const { older } = releaseNeighbors(page, lang);
  const latest = releasePages(lang, product)[0]?.url === page.url;
  const siblings = (page.data.with ?? []).map((tag) => ({ tag, pkg: releasedPackage(tag), href: releaseLinkOf(tag, lang) }));
  const posts = postsOfRelease(`${pkg.name}@${version}`, lang);

  return (
    <header className="d-head d-head-release">
      {fallback ? <p className="d-fallback">{fallback}</p> : null}
      <p className="d-crumb tb-in" style={step(0)}>
        {/* The site lists one product's releases: turno's are on its own site. */}
        <Link href={localePath(lang, `/releases/${product}`)}>{t.releases}</Link>
        <span aria-hidden className="d-crumb-sep">
          /
        </span>
        <Link href={localePath(lang, `/releases/${product}`)}>{name}</Link>
        {/* The version closes the trail on screen; the heading says it right after. */}
        <span aria-hidden>
          <span className="d-crumb-sep">/</span>
          <span className="d-crumb-here">{version}</span>
        </span>
        {older ? (
          <Link href={older.url} className="tb-pill tb-pill-o tb-pill-m d-crumb-back" aria-label={`${t.olderVersion}: ${name} ${older.data.version}`}>
            <span aria-hidden>←</span> {older.data.version}
          </Link>
        ) : null}
      </p>
      <p className="d-rel-product tb-in" style={step(1)}>
        <Orb size="s" />
        <span>{name}</span>
        {latest ? (
          <span className="tb-pill tb-pill-ok">
            <i aria-hidden />
            {t.latest}
          </span>
        ) : null}
      </p>
      <DocsTitle lang={contentLang} className="d-title d-num tb-in" style={step(1)}>
        <span className="tb-sr">{name} </span>
        {version}
      </DocsTitle>
      {notes.headline ? (
        <p lang={contentLang} className="d-rel-headline tb-in" style={step(2)}>
          {accentLast(notes.headline)}
        </p>
      ) : (
        <DocsDescription lang={contentLang} className="d-lead tb-in" style={step(2)}>
          {page.data.description}
        </DocsDescription>
      )}
      <div className="d-chips tb-in" style={step(3)}>
        <span className="tb-ch">
          {t.released} <time dateTime={date}>{releaseDate(date, lang)}</time>
        </span>
        <a href={`https://www.npmjs.com/package/${pkg.name}/v/${version}`} rel="noreferrer noopener" className="tb-ch d-action">
          <b>npm</b>
          {pkg.name} {version}
        </a>
        {siblings.map((sibling) => {
          const label = `${t.with} ${packageLabel(sibling.tag)}`;
          // Its page here, its page on turno's site, or its GitHub release.
          return sibling.href?.startsWith("/") ? (
            <Link key={sibling.pkg.name} href={sibling.href} className="tb-ch d-action">
              {label}
            </Link>
          ) : (
            <a key={sibling.pkg.name} href={sibling.href ?? sibling.pkg.release} rel="noreferrer noopener" className="tb-ch d-action">
              {label}
              <span aria-hidden> ↗</span>
            </a>
          );
        })}
        <a href={pkg.release} rel="noreferrer noopener" className="tb-ch d-action">
          {t.githubRelease}
          <span aria-hidden> ↗</span>
        </a>
        <a href={pkg.changelog} rel="noreferrer noopener" className="tb-ch d-action">
          {t.changelog}
          <span aria-hidden> ↗</span>
        </a>
        {posts.map((post) => (
          <Link key={post.url} href={post.url} className="tb-ch d-action d-chip-post">
            <b>{t.blog}</b>
            <span>{post.data.title}</span>
          </Link>
        ))}
        {actions}
      </div>
      <Glance notes={notes} lang={lang} />
    </header>
  );
}

/** How many items each section of changes holds, as tiles that jump to the section. */
function Glance({ notes, lang }: { notes: ReleaseNotes; lang: string }) {
  const t = releaseText(lang);
  if (notes.sections.length === 0) return null;
  return (
    <nav aria-label={t.glanceLabel} className="d-glance">
      <ul className="tb-stg">
        {notes.sections.map((section) => {
          const words = t.glance[section.id];
          const label = words ? words[section.count === 1 ? 0 : 1] : section.title;
          return (
            <li key={section.id}>
              <a href={`#${section.id}`} className="d-gt">
                <b>{section.count}</b>
                <span>{label}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
