import Link from "next/link";
import { PackageChip } from "@/components/releases/package-chip";
import { releaseDate, releasedPackage } from "@/components/releases/data";
import { type PostPage, postNeighbors, readingMinutes } from "@/lib/blog";
import { AUTHOR, lastChange, TAGS } from "@/lib/blog-frontmatter";
import { localePath } from "@/lib/layout.shared";
import { PRODUCTS } from "@/lib/release-frontmatter";
import { siteHref } from "@/lib/other-site";
import { releaseLinkOf } from "@/lib/releases";
import { PostActions } from "./post-actions";

/*
 * The apparatus around a post's text, all from its frontmatter: the header over it (where it
 * sits, title, deck, when, how long, the facts strip and the actions) and the end under it (the
 * evidence, the posts on either side, the author). Styles: app/blog.css.
 */

/** The id of the evidence block at the end of a post: the thread's last knot links it. */
export const EVIDENCE_ID = "post-evidence";

const FEED = "/blog/feed.xml";

/** The releases a post is about, each with its page on this site or on turno browser's, or its GitHub release when the package has none. */
function postReleases(page: PostPage, lang: string) {
  return (page.data.releases ?? []).map((tag) => {
    const pkg = releasedPackage(tag);
    return { pkg, href: releaseLinkOf(tag, lang) };
  });
}

function ReleaseChips({ page, lang }: { page: PostPage; lang: string }) {
  return (
    <ul className="b-chips">
      {postReleases(page, lang).map(({ pkg, href }) => (
        <li key={pkg.name + pkg.version}>
          {href ? (
            <Link href={href} className="b-chip-link" title="Release notes">
              <PackageChip name={pkg.name} version={pkg.version} />
            </Link>
          ) : (
            <a href={pkg.release} className="b-chip-link" rel="noreferrer noopener" title="GitHub release">
              <PackageChip name={pkg.name} version={pkg.version} />
              <span aria-hidden className="b-chip-out">
                ↗
              </span>
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

function MethodLink({ method: written }: { method: string }) {
  // A path of turno browser's site leads there (lib/other-site.ts).
  const method = siteHref(written);
  return method.startsWith("/") ? (
    <Link href={method} className="b-link">
      Method
    </Link>
  ) : (
    <a href={method} className="b-link" rel="noreferrer noopener">
      Method<span aria-hidden> ↗</span>
    </a>
  );
}

export async function PostHeader({ page, lang, contentLang, sourceUrl }: { page: PostPage; lang: string; contentLang?: string; sourceUrl: string }) {
  const { title, description, date, tags, product, measured, method, environment } = page.data;
  const updated = lastChange(page.data);
  const minutes = await readingMinutes(page);
  const releases = page.data.releases ?? [];

  return (
    <header className="b-head">
      <p className="b-eyebrow">
        <Link href={localePath(lang, "/blog")}>Blog</Link>
        {tags.map((tag) => (
          <span key={tag}>{TAGS[tag]}</span>
        ))}
        {product ? <span className="b-eyebrow-product">{PRODUCTS[product].name}</span> : null}
      </p>
      <h1 className="b-title" lang={contentLang}>
        {title}
      </h1>
      {description ? (
        <p className="b-deck" lang={contentLang}>
          {description}
        </p>
      ) : null}
      <div className="b-meta">
        <p className="b-meta-line">
          <time dateTime={date}>{releaseDate(date)}</time>
          <span>{minutes} min read</span>
          {updated ? (
            <a href={`#${EVIDENCE_ID}`}>
              Updated <time dateTime={updated}>{releaseDate(updated)}</time>
            </a>
          ) : null}
        </p>
        <PostActions url={page.url} source={sourceUrl} feed={FEED} />
      </div>
      <dl className="b-facts">
        {releases.length > 0 ? (
          <div className="b-fact">
            <dt>Shipped in</dt>
            <dd>
              <ReleaseChips page={page} lang={lang} />
            </dd>
          </div>
        ) : null}
        {measured && method ? (
          <div className="b-fact b-fact-grow">
            <dt>Measured</dt>
            <dd>
              <span className="b-fact-line">
                <time dateTime={measured}>{releaseDate(measured)}</time>
                <MethodLink method={method} />
              </span>
              {environment ? <span className="b-fact-note b-env">{environment}</span> : null}
            </dd>
          </div>
        ) : null}
        <div className="b-fact">
          <dt>Author</dt>
          <dd>
            <a href={AUTHOR.url} rel="author noopener" className="b-link">
              {AUTHOR.name}
            </a>
          </dd>
        </div>
      </dl>
    </header>
  );
}

export function PostEnd({ page, lang, sourceUrl }: { page: PostPage; lang: string; sourceUrl: string }) {
  const { measured, method, environment, changes = [] } = page.data;
  const { older, newer } = postNeighbors(page, lang);
  const releases = page.data.releases ?? [];

  return (
    <footer className="b-end">
      <section id={EVIDENCE_ID} className="b-evidence" aria-labelledby={`${EVIDENCE_ID}-title`}>
        <h2 id={`${EVIDENCE_ID}-title`} className="b-end-title">
          Evidence
        </h2>
        <dl className="b-cells">
          <div className="b-cell">
            <dt>Method</dt>
            <dd>
              {measured && method ? (
                <span className="b-fact-line">
                  <span>
                    Measured <time dateTime={measured}>{releaseDate(measured)}</time>
                  </span>
                  <MethodLink method={method} />
                </span>
              ) : (
                <span className="b-dim">No measurements in this post.</span>
              )}
            </dd>
          </div>
          {environment ? (
            <div className="b-cell">
              <dt>Environment</dt>
              <dd className="b-env">{environment}</dd>
            </div>
          ) : null}
          {releases.length > 0 ? (
            <div className="b-cell">
              <dt>Releases</dt>
              <dd>
                <ReleaseChips page={page} lang={lang} />
              </dd>
            </div>
          ) : null}
          <div className="b-cell">
            <dt>Copies</dt>
            <dd>
              <span className="b-fact-line">
                <a href={`${page.url}.md`} className="b-link" type="text/markdown">
                  Markdown
                </a>
                <a href={sourceUrl} className="b-link" rel="noreferrer noopener">
                  Source file<span aria-hidden> ↗</span>
                </a>
              </span>
            </dd>
          </div>
          <div className="b-cell b-cell-wide">
            <dt>Changes</dt>
            <dd>
              {changes.length > 0 ? (
                <ol className="b-changes">
                  {changes.map((change) => (
                    <li key={change.date + change.note}>
                      <time dateTime={change.date}>{releaseDate(change.date)}</time>
                      <span>{change.note}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <span className="b-dim">No changes since it was published.</span>
              )}
            </dd>
          </div>
        </dl>
      </section>

      <nav aria-label="Other posts" className="b-pager">
        {older ? (
          <Link href={older.url} className="b-pager-cell" rel="prev">
            <span className="b-pager-dir">
              <span aria-hidden>←</span> Older
            </span>
            <span className="b-pager-name">{older.data.title}</span>
          </Link>
        ) : (
          <span className="b-pager-cell b-pager-none">
            <span className="b-pager-dir">The first post</span>
          </span>
        )}
        {newer ? (
          <Link href={newer.url} className="b-pager-cell b-pager-next" rel="next">
            <span className="b-pager-dir">
              Newer <span aria-hidden>→</span>
            </span>
            <span className="b-pager-name">{newer.data.title}</span>
          </Link>
        ) : (
          <span className="b-pager-cell b-pager-next b-pager-none">
            <span className="b-pager-dir">The newest post</span>
          </span>
        )}
      </nav>
      <p className="b-end-links">
        <Link href={localePath(lang, "/blog")}>All posts</Link>
        <a href={FEED} type="application/atom+xml">
          Feed
        </a>
      </p>
      <p className="b-author">
        Written by{" "}
        <a href={AUTHOR.url} rel="author noopener" className="b-link">
          {AUTHOR.name}
        </a>
        , who builds turno and turno-browser.
      </p>
    </footer>
  );
}
