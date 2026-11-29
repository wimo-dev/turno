import Link from "next/link";
import { releaseDate } from "@/components/releases/data";
import { postPages } from "@/lib/blog";
import { TAGS } from "@/lib/blog-frontmatter";
import { PRODUCTS } from "@/lib/release-frontmatter";

/**
 * Every post, newest first, from the posts' frontmatter, on the same line as the list of
 * releases: a new post file shows up here with no edit to the list. `lang` is set by the page view.
 *
 *   <PostList />
 */
export function PostList({ lang = "en" }: { lang?: string }) {
  const pages = postPages(lang);
  if (pages.length === 0) return <p>No posts yet.</p>;
  return (
    <ol className="d-line">
      {pages.map((page) => (
        <li key={page.url} className="d-line-item">
          <span aria-hidden className="d-line-knot" />
          <p className="d-line-meta">
            <time dateTime={page.data.date}>{releaseDate(page.data.date)}</time>
            {page.data.product ? <span>{PRODUCTS[page.data.product].name}</span> : null}
          </p>
          <h2 className="d-line-version">
            <Link href={page.url}>{page.data.title}</Link>
          </h2>
          <div className="d-line-summary">
            <p>{page.data.description}</p>
          </div>
          <ul className="d-line-pkgs" aria-label="Tags">
            {page.data.tags.map((tag) => (
              <li key={tag}>
                <span className="d-chip">
                  <span>{TAGS[tag]}</span>
                </span>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  );
}
