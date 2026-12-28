import Link from "next/link";
import { i18n } from "@/lib/i18n";
import { type ReleaseNotes, type ReleaseTerm, releaseNotes } from "@/lib/release-notes";
import { PRODUCTS, type Product, parseTag } from "@/lib/release-frontmatter";
import { type ReleaseContributors, type ReleasePage, releaseContributors, releaseKind, releasePages } from "@/lib/releases";
import { source } from "@/lib/source";
import { type FilterOption, Filter } from "@/components/site/filter";
import { logins, PeopleOrbs } from "./contributors";
import { packageLabel, releaseDate } from "./data";
import { Rhythm } from "./rhythm";
import { releaseText } from "./text";
import { openHyphens } from "@/components/docs/head-parts";

/**
 * Every release page, newest first, from the pages' frontmatter and text: the latest version of each product as a feature card, the rhythm of releases, then
 * "Every version" with the filter (All, Minor, Patch) and a row per version on a line. A new
 * release file shows up here with no edit to the list.
 *
 *   <ReleaseList />                    both products, each version named with its product
 *   <ReleaseList product="browser" />  one product
 *
 * `lang` is set by the page view.
 */
export async function ReleaseList({ product, lang = "en" }: { product?: Product; lang?: string }) {
  const t = releaseText(lang);
  const pages = releasePages(lang, product);
  const products = (Object.keys(PRODUCTS) as Product[]).filter((p) => (product ? p === product : pages.some((page) => page.data.product === p)));
  const notes = new Map(await Promise.all(pages.map(async (page) => [page.url, await releaseNotes(page)] as const)));
  const latest = products.flatMap((p) => pages.find((page) => page.data.product === p) ?? []);
  const minors = pages.filter((page) => releaseKind(page.data.version) === "minor").length;
  const counts = { all: pages.length, minor: minors, patch: pages.length - minors };
  const options: FilterOption[] = (["all", "minor", "patch"] as const).map((key) => ({
    key,
    label: t.filter[key],
    count: counts[key],
    status: t.shown(counts[key]),
  }));
  const [every, version] = t.everyVersion;

  return (
    <div className="d-rl not-prose">
      {latest.map((page) => (
        <LatestRelease key={page.url} page={page} notes={notes.get(page.url)!} lang={lang} />
      ))}
      <Rhythm pages={pages} products={products} lang={lang} />
      <Filter
        className="d-rl-list"
        barClassName="d-rl-bar"
        groupClassName="d-rl-filter"
        heading={
          <h2 className="d-rl-h">
            {every}
            <em>{version}</em>
          </h2>
        }
        label={t.filterLabel}
        options={options}
      >
        <ol className="d-rows">
          {pages.map((page) => (
            <ReleaseRow
              key={page.url}
              page={page}
              notes={notes.get(page.url)!}
              lang={lang}
              named={!product}
              latest={latest.includes(page)}
            />
          ))}
        </ol>
      </Filter>
    </div>
  );
}

/** The language of a page's own text: English when the page under /es is the English one standing in. */
function textLang(page: ReleasePage, lang: string): string | undefined {
  if (lang === i18n.defaultLanguage) return undefined;
  return source.getPage(page.slugs, i18n.defaultLanguage)?.data === page.data ? i18n.defaultLanguage : undefined;
}

/** The other products published with a version (turno with turno-browser), as "with turno 0.13.3". */
function withLabels(page: ReleasePage, lang: string): string[] {
  const t = releaseText(lang);
  const packages = new Set(Object.values(PRODUCTS).map((p) => p.package as string));
  return (page.data.with ?? []).filter((tag) => packages.has(parseTag(tag)?.name ?? "")).map((tag) => `${t.with} ${packageLabel(tag)}`);
}

function Terms({ terms, lang }: { terms: ReleaseTerm[]; lang?: string }) {
  if (terms.length === 0) return null;
  return (
    <ul lang={lang} className="d-terms">
      {terms.map((term) => (
        <li key={term.text} className={`tb-pill${term.highlight ? " tb-pill-a" : ""}${term.code ? " tb-pill-m" : ""}`}>
          {term.text}
        </li>
      ))}
    </ul>
  );
}

function People({ people, lang, size }: { people: ReleaseContributors; lang: string; size: number }) {
  const t = releaseText(lang);
  const commits = people.people.reduce((sum, person) => sum + person.commits, 0);
  const first = people.people.filter((person) => person.first);
  return (
    <>
      <PeopleOrbs people={people.people} size={size} />
      <span className="d-meta">
        {logins(people.people)} · {t.commits(commits)}
      </span>
      {first.length > 0 ? (
        <span className="tb-pill tb-pill-ok tb-pill-m d-first">
          {t.first} · {logins(first)}
        </span>
      ) : null}
    </>
  );
}

/**
 * The newest version of a product as a feature card: the day and the version large on
 * the left; on the right the package, the title of its first highlight, its description, the
 * phrases its notes open with, who made it and the way in.
 */
function LatestRelease({ page, notes, lang }: { page: ReleasePage; notes: ReleaseNotes; lang: string }) {
  const t = releaseText(lang);
  const { product, version, date, description } = page.data;
  const name = PRODUCTS[product].name;
  const people = releaseContributors(page);
  const own = textLang(page, lang);
  return (
    <div className="d-latest">
      <div className="d-latest-l">
        <p className="d-latest-pills">
          <span className="tb-pill tb-pill-ok">
            <i aria-hidden />
            {t.latest}
          </span>
          <span className="tb-pill tb-pill-m">
            <time dateTime={date}>{releaseDate(date, lang)}</time>
          </span>
        </p>
        <p aria-hidden className="d-latest-num">
          {version}
        </p>
      </div>
      <div className="d-latest-r">
        {/* The card is one link: this one, stretched over it (app/docs-theme.css). */}
        <Link href={page.url} className="d-latest-link d-stretch">
          {name} {version}
        </Link>
        {notes.headline ? (
          <p lang={own} className="d-latest-head">
            {openHyphens(notes.headline)}
          </p>
        ) : null}
        <p lang={own} className="d-latest-desc">
          {description}
        </p>
        <Terms terms={notes.terms} lang={own} />
        <div className="d-latest-foot">
          {people ? (
            <>
              <PeopleOrbs people={people.people} size={30} />
              <span className="d-meta">
                {[logins(people.people), people.pullRequests > 0 ? t.pulls(people.pullRequests) : undefined, ...withLabels(page, lang)]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </>
          ) : (
            <span className="d-meta">{withLabels(page, lang).join(" · ")}</span>
          )}
          <span className="d-gap" />
          <span aria-hidden className="tb-go">
            {t.read} →
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * One version on the line: its day (and the product published with it) on the left, a lit orb
 * for a minor version or a small dot for a patch on the line, then the card: the version, its
 * kind, its description, the phrases its notes open with and who made it. The version is the
 * link, stretched over the card.
 */
function ReleaseRow({
  page,
  notes,
  lang,
  named,
  latest,
}: {
  page: ReleasePage;
  notes: ReleaseNotes;
  lang: string;
  named: boolean;
  latest: boolean;
}) {
  const t = releaseText(lang);
  const { product, version, date, description } = page.data;
  const name = PRODUCTS[product].name;
  const kind = releaseKind(version);
  const people = releaseContributors(page);
  const own = textLang(page, lang);
  return (
    <li className="d-row" data-k={kind}>
      <p className="d-row-when">
        <time dateTime={date}>{releaseDate(date, lang)}</time>
        {withLabels(page, lang).map((label) => (
          <span key={label} className="tb-pill tb-pill-m">
            {label}
          </span>
        ))}
      </p>
      <span aria-hidden className="d-row-node">
        <i className={kind === "minor" ? "d-mo" : "d-pt"} />
      </span>
      <div className="d-rc">
        <div className="d-rc-top">
          <h3 className="d-rc-v">
            <Link href={page.url} className="d-stretch">
              {named ? <span className="d-rc-name">{name} </span> : <span className="tb-sr">{name} </span>}
              {version}
            </Link>
          </h3>
          <span className="tb-pill tb-pill-o tb-pill-m">{t[kind]}</span>
          {latest ? (
            <span className="tb-pill tb-pill-ok">
              <i aria-hidden />
              {t.latest}
            </span>
          ) : null}
        </div>
        <p lang={own} className="d-rc-desc">
          {description}
        </p>
        <Terms terms={notes.terms.slice(0, 4)} lang={own} />
        <div className="d-rc-foot">
          {people ? <People people={people} lang={lang} size={26} /> : null}
          <span className="d-gap" />
          <span aria-hidden className="tb-go">
            {t.readShort} →
          </span>
        </div>
      </div>
    </li>
  );
}
