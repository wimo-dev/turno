import Link from "next/link";
import { PackageChip } from "@/components/releases/package-chip";
import { releaseDate, releasedPackage } from "@/components/releases/data";
import type { PostPage } from "@/lib/blog";
import { AUTHOR, TAGS } from "@/lib/blog-frontmatter";
import { PRODUCTS } from "@/lib/release-frontmatter";
import { releasePageOf } from "@/lib/releases";

/**
 * The facts of a post, under its title, all from the frontmatter: when it was published and
 * updated, who wrote it, its tags and product, the releases it is about (their pages, or their
 * GitHub release when a package has no page) and when its numbers were measured, with the way.
 * It reuses the look of the release facts (components/releases/release-facts.tsx).
 */
export function PostFacts({ page, lang }: { page: PostPage; lang: string }) {
  const { date, updated, tags, product, measured, method } = page.data;
  const releases = (page.data.releases ?? []).map((tag) => ({ pkg: releasedPackage(tag), page: releasePageOf(tag, lang) }));

  return (
    <div className="d-post">
      <dl className="d-rel-facts">
        <div className="d-rel-fact">
          <dt>Published</dt>
          <dd>
            <time dateTime={date}>{releaseDate(date)}</time>
            {updated ? (
              <>
                <br />
                Updated <time dateTime={updated}>{releaseDate(updated)}</time>
              </>
            ) : null}
          </dd>
        </div>
        <div className="d-rel-fact">
          <dt>Author</dt>
          <dd>
            <span className="d-rel-pkg-links">
              <a href={AUTHOR.url} rel="author noopener">
                {AUTHOR.name}
              </a>
            </span>
          </dd>
        </div>
        <div className="d-rel-fact d-rel-fact-wide">
          <dt>{product ? "Tags and product" : "Tags"}</dt>
          <dd>
            <span className="d-rel-pkg">
              {tags.map((tag) => (
                <span key={tag} className="d-chip">
                  <span>{TAGS[tag]}</span>
                </span>
              ))}
              {product ? <span>{PRODUCTS[product].name}</span> : null}
            </span>
          </dd>
        </div>
        {releases.length > 0 ? (
          <div className="d-rel-fact d-rel-fact-wide">
            <dt>Releases</dt>
            <dd>
              <ul className="d-rel-pkgs">
                {releases.map((release) => (
                  <li key={release.pkg.name + release.pkg.version} className="d-rel-pkg">
                    <PackageChip name={release.pkg.name} version={release.pkg.version} />
                    <span className="d-rel-pkg-links">
                      {release.page ? (
                        <Link href={release.page.url}>Release notes</Link>
                      ) : (
                        <a href={release.pkg.release} rel="noreferrer noopener">
                          GitHub release<span aria-hidden> ↗</span>
                        </a>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
        {measured && method ? (
          <div className="d-rel-fact d-rel-fact-wide">
            <dt>Measurements</dt>
            <dd>
              <span className="d-rel-pkg">
                <span>
                  Numbers measured on <time dateTime={measured}>{releaseDate(measured)}</time>
                </span>
                <span className="d-rel-pkg-links">
                  {method.startsWith("/") ? (
                    <Link href={method}>Method</Link>
                  ) : (
                    <a href={method} rel="noreferrer noopener">
                      Method<span aria-hidden> ↗</span>
                    </a>
                  )}
                </span>
              </span>
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}
