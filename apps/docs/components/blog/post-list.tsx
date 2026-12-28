import Link from "next/link";
import { monthDate, releaseDate, shortDate } from "@/components/releases/data";
import { type FilterOption, Filter } from "@/components/site/filter";
import { type PostPage, postPages } from "@/lib/blog";
import { Cover } from "./cover";
import { postPalette, TAG_ORDER, TAG_PALETTE, TagChip } from "./tags";
import { blogText } from "./text";
import { openHyphens } from "@/components/docs/head-parts";

/**
 * Every post, newest first, from the posts' frontmatter: the latest
 * post as the feature with its cover, the next three as cards, then "Every post" with the tag
 * filter and a row per post, grouped by month. A new post file shows up here with no edit to the
 * list. Covers come from each post's tags and stat (components/blog/cover.tsx). `lang` is set by
 * the page view. Styles: app/blog.css.
 *
 *   <PostList />
 */
export function PostList({ lang = "en" }: { lang?: string }) {
  const t = blogText(lang);
  const pages = postPages(lang);
  if (pages.length === 0) return null;
  const [latest, ...rest] = pages as [PostPage, ...PostPage[]];

  const months = new Map<string, PostPage[]>();
  for (const page of pages) {
    const month = page.data.date.slice(0, 7);
    months.set(month, [...(months.get(month) ?? []), page]);
  }
  const tags = TAG_ORDER.filter((tag) => pages.some((page) => page.data.tags.includes(tag)));
  const options: FilterOption[] = [
    { key: "all", label: t.all, count: pages.length, status: t.shown(pages.length) },
    ...tags.map((tag) => {
      const count = pages.filter((page) => page.data.tags.includes(tag)).length;
      return { key: tag, label: tag, count, status: t.shown(count), className: TAG_PALETTE[tag] };
    }),
  ];
  const [every, post] = t.everyPost;

  return (
    <div className="b-list not-prose">
      <section aria-label={t.latest}>
        <Feature page={latest} lang={lang} />
        {rest.length > 0 ? (
          <ul className="b-cards tb-stg">
            {rest.slice(0, 3).map((page) => (
              <li key={page.url}>
                <PostCard page={page} lang={lang} />
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <Filter
        className="b-every"
        barClassName="b-every-bar"
        groupClassName="b-every-filter"
        items=".b-row"
        heading={
          <h2 className="b-sh">
            {every}
            <em>{post}</em>
          </h2>
        }
        label={t.filterLabel}
        options={options}
      >
        {[...months].map(([month, posts]) => (
          <section key={month} className="b-month" aria-labelledby={`month-${month}`}>
            <h3 id={`month-${month}`} className="b-month-label">
              {monthName(month, lang)}
            </h3>
            <ol className="tb-stg">
              {posts.map((page) => (
                <PostRow key={page.url} page={page} lang={lang} />
              ))}
            </ol>
          </section>
        ))}
      </Filter>
    </div>
  );
}

/** "2026-12" to "December 2026" ("diciembre de 2026" in Spanish), as the other dates of the blog. */
function monthName(month: string, lang: string): string {
  return monthDate(`${month}-01`, lang);
}

/** The latest post, large: its tags, day, title, description and facts beside its cover. */
function Feature({ page, lang }: { page: PostPage; lang: string }) {
  const t = blogText(lang);
  const { date, tags, title, description, measured, releases } = page.data;
  return (
    <Link href={page.url} className={`b-feat ${postPalette(tags)}`}>
      <div className="b-feat-text">
        <div className="b-feat-tags">
          {tags.map((tag) => (
            <TagChip key={tag} tag={tag} />
          ))}
          <time className="b-date" dateTime={date}>
            {releaseDate(date, lang)}
          </time>
        </div>
        <h2 className="b-feat-title">{openHyphens(title)}</h2>
        {description ? <p className="b-feat-dek">{description}</p> : null}
        <div className="b-feat-foot">
          {measured ? (
            <span className="tb-pill tb-pill-m">
              {t.measured} {measured}
            </span>
          ) : null}
          {(releases ?? []).map((tag) => (
            <span key={tag} className="tb-pill tb-pill-m">
              {tag.replace("@", " ")}
            </span>
          ))}
          <span className="b-feat-go tb-go">
            {t.readPost} <span aria-hidden>→</span>
          </span>
        </div>
      </div>
      <Cover page={page} kind="feature" />
    </Link>
  );
}

/** A post as a card: the cover on top, then its first tag, day, title and description. */
export function PostCard({ page, lang, side = false }: { page: PostPage; lang: string; side?: boolean }) {
  const { date, tags, title, description } = page.data;
  return (
    <Link href={page.url} className={`b-card ${postPalette(tags)}`} data-side={side ? "" : undefined}>
      <div className="b-card-bd">
        <div className="b-card-top">
          <TagChip tag={tags[0]!} />
          {side ? null : (
            <time className="b-date" dateTime={date}>
              {shortDate(date, lang)}
            </time>
          )}
        </div>
        <h3 className="b-card-title">{openHyphens(title)}</h3>
        {description ? <p className="b-card-dek">{description}</p> : null}
      </div>
      <Cover page={page} kind={side ? "side" : "card"} />
    </Link>
  );
}

/** A post on the list: its day, title and tags, and its number on the right. */
function PostRow({ page, lang }: { page: PostPage; lang: string }) {
  const { date, tags, title, stat } = page.data;
  return (
    <li className="b-row" data-keys={tags.join(" ")}>
      <Link href={page.url} className={`b-row-link ${postPalette(tags)}`}>
        <time className="b-row-date" dateTime={date}>
          {shortDate(date, lang)}
        </time>
        <span className="b-row-main">
          <span className="b-row-title">{openHyphens(title)}</span>
          <span className="b-row-tags">
            {tags.map((tag) => (
              <TagChip key={tag} tag={tag} />
            ))}
          </span>
        </span>
        {stat ? (
          <span className="b-row-stat">
            <b>{stat.value}</b>
            <span>{stat.label}</span>
          </span>
        ) : null}
      </Link>
    </li>
  );
}
