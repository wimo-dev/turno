import Link from "next/link";
import type { ReactNode } from "react";
import { accentLast, step } from "@/components/docs/head-parts";
import { packageLabel, releaseDate, releasedPackage } from "@/components/releases/data";
import { type PostPage, relatedPosts } from "@/lib/blog";
import { AUTHOR, lastChange } from "@/lib/blog-frontmatter";
import { localePath } from "@/lib/layout.shared";
import { siteHref } from "@/lib/other-site";
import { releaseLinkOf } from "@/lib/releases";
import { Cover } from "./cover";
import { PostCard } from "./post-list";
import { PostActions } from "./post-actions";
import { TAG_PALETTE, TagChip } from "./tags";
import { blogText } from "./text";

/*
 * The parts around a post's text, all from its frontmatter: the head
 * (trail, title, description, the line of facts), the cover with the headline number, the box of
 * the number in the rail, and the end (the evidence, changes, tags and actions, related posts).
 * Styles: app/blog.css.
 */

/** The id of the evidence at the end of a post: the record of how it was made and where it lives. */
const EVIDENCE_ID = "post-evidence";
/** The id of the list of changes, linked from "updated" in the head. */
const CHANGES_ID = "post-changes";

/** A link to a site path or to another site, which says so. */
function Out({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return href.startsWith("/") ? (
    <Link href={href} className={className}>
      {children}
    </Link>
  ) : (
    <a href={href} className={className} rel="noreferrer noopener">
      {children}
      <span aria-hidden> ↗</span>
    </a>
  );
}

/** The releases a post is about, each with its page on this site or on turno's, or its GitHub release when the package has none. */
function postReleases(page: PostPage, lang: string) {
  return (page.data.releases ?? []).map((tag) => {
    const release = releaseLinkOf(tag, lang);
    return { tag, label: packageLabel(tag), href: release ?? releasedPackage(tag).release, onSite: release !== undefined };
  });
}

export function PostHeader({ page, lang, contentLang }: { page: PostPage; lang: string; contentLang?: string }) {
  const t = blogText(lang);
  const { title, description, date, tags, measured, environment } = page.data;
  const updated = lastChange(page.data);
  const releases = postReleases(page, lang);

  return (
    <header>
      <nav className="b-crumb tb-in" aria-label={t.breadcrumb} style={step(0)}>
        <Link href={localePath(lang, "/blog")}>Blog</Link>
        <span aria-hidden>/</span>
        {tags.map((tag) => (
          <TagChip key={tag} tag={tag} />
        ))}
      </nav>
      <h1 className="b-title tb-in" style={step(1)} lang={contentLang}>
        {accentLast(title)}
      </h1>
      {description ? (
        <p className="b-dek tb-in" style={step(2)} lang={contentLang}>
          {description}
        </p>
      ) : null}
      <dl className="b-meta tb-in" style={step(3)}>
        <div>
          <dt>{t.published}</dt>
          <dd>
            <time dateTime={date}>{releaseDate(date, lang)}</time>
          </dd>
        </div>
        {updated ? (
          <div>
            <dt>{t.updated}</dt>
            <dd>
              <a href={`#${CHANGES_ID}`}>
                <time dateTime={updated}>{releaseDate(updated, lang)}</time>
              </a>
            </dd>
          </div>
        ) : null}
        {measured ? (
          <div>
            <dt>{t.measured}</dt>
            <dd>
              <time dateTime={measured}>{measured}</time>
            </dd>
          </div>
        ) : null}
        {releases.length > 0 ? (
          <div>
            <dt>{releases.length === 1 ? t.release : t.releases}</dt>
            <dd className="b-meta-links">
              {releases.map((release) => (
                <Out key={release.tag} href={release.href}>
                  {release.label}
                </Out>
              ))}
            </dd>
          </div>
        ) : null}
        {environment ? (
          <div className="b-meta-env">
            <dt>{t.environment}</dt>
            <dd>{environment}</dd>
          </div>
        ) : null}
      </dl>
    </header>
  );
}

/** The cover at the head of a post: the number with the day it was measured and the way to the method. */
export function PostCover({ page, lang }: { page: PostPage; lang: string }) {
  const t = blogText(lang);
  const { measured, method, stat } = page.data;
  // A method written as a path that moved in the split leads to its new address (lib/other-site.ts).
  return (
    <div className="b-post-cover tb-in" style={step(4)}>
      <Cover page={page} kind="post">
        {stat && measured && method ? (
          <div className="b-cov-pills">
            <span className="tb-pill tb-pill-m">
              {t.measured} {measured}
            </span>
            <Out href={siteHref(method)} className="tb-pill tb-pill-m">
              {t.howMeasured}
            </Out>
          </div>
        ) : null}
      </Cover>
    </div>
  );
}

/** The box of the rail with the headline number ("the number"). */
export function NumberBox({ page, lang }: { page: PostPage; lang: string }) {
  const { stat, measured } = page.data;
  if (!stat) return null;
  const t = blogText(lang);
  return (
    <div className="b-pk">
      <span className="b-pk-k">{t.theNumber}</span>
      <span className="b-pk-v">{stat.value}</span>
      <span className="b-pk-l">
        {stat.label}
        {measured ? `, ${t.measured} ${measured}` : ""}
      </span>
    </div>
  );
}

export function PostEnd({ page, lang, sourceUrl }: { page: PostPage; lang: string; sourceUrl: string }) {
  const t = blogText(lang);
  const { measured, method, changes = [], tags } = page.data;
  const releases = postReleases(page, lang);
  const related = relatedPosts(page, lang);
  const file = sourceUrl.split("/blob/main/")[1] ?? sourceUrl;
  const [by, name, rest] = t.author(AUTHOR.name);
  const [keep, reading] = t.keepReading;

  return (
    <footer className="b-end">
      <section id={EVIDENCE_ID} className="b-evidence" aria-labelledby={`${EVIDENCE_ID}-h`}>
        <h2 id={`${EVIDENCE_ID}-h`} className="b-end-h">
          {t.evidence}
        </h2>
        <ul className="b-src">
          {measured && method ? (
            <li>
              <Out href={siteHref(method)}>
                <small>{t.method}</small>
                <span>
                  {t.howMeasured}, {measured}
                </span>
              </Out>
            </li>
          ) : null}
          {releases.map((release) => (
            <li key={release.tag}>
              <Out href={release.href}>
                <small>{release.onSite ? t.releasePage : t.githubRelease}</small>
                <span>{release.label}</span>
              </Out>
            </li>
          ))}
          <li>
            <a href={`${page.url}.md`} type="text/markdown">
              <small>{t.markdown}</small>
              <span>{page.url}.md</span>
            </a>
          </li>
          <li>
            <Out href={sourceUrl}>
              <small>{t.sourceFile}</small>
              <span>{file}</span>
            </Out>
          </li>
        </ul>
        {changes.length > 0 ? (
          <>
            <h3 id={CHANGES_ID} className="b-end-h3">
              {t.changes}
            </h3>
            <ol className="b-src">
              {changes.map((change) => (
                <li key={change.date + change.note}>
                  <span className="b-src-row">
                    <small>
                      <time dateTime={change.date}>{change.date}</time>
                    </small>
                    <span>{change.note}</span>
                  </span>
                </li>
              ))}
            </ol>
          </>
        ) : null}
      </section>

      <div className="b-end-row">
        {tags.map((tag) => (
          <span key={tag} className={`tb-pill tb-pill-a tb-pill-m ${TAG_PALETTE[tag]}`}>
            {tag}
          </span>
        ))}
        <span className="b-end-gap" />
        <PostActions url={page.url} source={sourceUrl} lang={lang} items={["link", "markdown", "source"]} />
      </div>
      <p className="b-author">
        {by}
        <a href={AUTHOR.url} rel="author noopener">
          {name}
        </a>
        {rest}
      </p>

      {related.length > 0 ? (
        <section className="b-more" aria-labelledby="post-more-h">
          <h2 id="post-more-h" className="b-sh">
            {keep}
            <em>{reading}</em>
          </h2>
          <ul className="b-more-cards tb-stg">
            {related.map((post) => (
              <li key={post.url}>
                <PostCard page={post} lang={lang} side />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </footer>
  );
}
