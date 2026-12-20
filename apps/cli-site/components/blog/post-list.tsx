import Link from "next/link";
import { releaseDate } from "@/components/releases/data";
import { type PostPage, postPages } from "@/lib/blog";
import { TAGS } from "@/lib/blog-frontmatter";
import { PRODUCTS } from "@/lib/release-frontmatter";

/**
 * Every post, newest first, from the posts' frontmatter, hanging on turno's blue thread like the
 * list of releases and grouped by year: a new post file shows up here with no edit to the list.
 * Each row is one link; its cover is the post's headline number (`stat`), not a picture. The
 * newest post opens the list larger. `lang` is set by the page view. Styles: app/blog.css.
 *
 *   <PostList />
 */
export function PostList({ lang = "en" }: { lang?: string }) {
  const pages = postPages(lang);
  if (pages.length === 0) return <p className="b-posts-none">No posts yet.</p>;
  const years = new Map<string, PostPage[]>();
  for (const page of pages) {
    const year = page.data.date.slice(0, 4);
    years.set(year, [...(years.get(year) ?? []), page]);
  }

  return (
    <div className="b-posts">
      <p className="b-posts-count">
        <span>
          {pages.length} {pages.length === 1 ? "post" : "posts"}
        </span>
        <a href="/blog/feed.xml" type="application/atom+xml">
          Feed
        </a>
      </p>
      {[...years].map(([year, posts]) => (
        <section key={year} className="b-year" aria-labelledby={`year-${year}`}>
          <h2 id={`year-${year}`} className="b-year-label">
            {year}
          </h2>
          <ol className="b-rows">
            {posts.map((page) => (
              <PostRow key={page.url} page={page} newest={page === pages[0]} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

function PostRow({ page, newest }: { page: PostPage; newest: boolean }) {
  const { date, tags, product, stat, description, title } = page.data;
  return (
    <li className="b-row" data-newest={newest ? "" : undefined} data-stat={stat ? "" : undefined}>
      <span aria-hidden className="b-row-knot" />
      <div className="b-row-main">
        <p className="b-row-date">
          <time dateTime={date}>{releaseDate(date)}</time>
        </p>
        <h3 className="b-row-title">
          <Link href={page.url}>{title}</Link>
        </h3>
        {description ? <p className="b-row-deck">{description}</p> : null}
        <p className="b-row-tags">
          {tags.map((tag) => (
            <span key={tag}>{TAGS[tag]}</span>
          ))}
          {product ? <span className="b-row-product">{PRODUCTS[product].name}</span> : null}
        </p>
      </div>
      {stat ? (
        <p className="b-stat">
          <span className="b-stat-value">{stat.value}</span>
          <span className="b-stat-label">{stat.label}</span>
        </p>
      ) : null}
    </li>
  );
}
