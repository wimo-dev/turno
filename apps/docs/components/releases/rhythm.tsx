import type { CSSProperties } from "react";
import { compareVersions, PRODUCTS, type Product } from "@/lib/release-frontmatter";
import { type ReleasePage, releaseKind } from "@/lib/releases";
import { releaseDate, shortDate } from "./data";
import { releaseText } from "./text";

const DAY = 86_400_000;
/** Labels under the line keep this much of the width apart (and away from the latest's label). */
const LABEL_GAP = 9;
/** The dots of one day stack upward, this far apart. */
const STACK = 13;

function dayOf(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`) / DAY;
}

/**
 * The rhythm of releases, as the canvas strip: every version a dot on a time line from the first
 * release to the latest, a lit orb for a minor version and a small dot for a patch, the dots of
 * one day stacked, some versions named under the line and a tick each week. One line per product
 * on the list of both. All of it from the release pages' dates and versions; the strip is a
 * picture of the list below it, so assistive tech gets its summary in the section's name.
 */
export function Rhythm({ pages, products, lang }: { pages: ReleasePage[]; products: Product[]; lang: string }) {
  const t = releaseText(lang);
  if (pages.length === 0) return null;
  const dates = pages.map((page) => page.data.date).sort();
  const firstDate = dates[0]!;
  const lastDate = dates[dates.length - 1]!;
  const start = dayOf(firstDate);
  const span = dayOf(lastDate) - start;
  const at = (iso: string) => (span > 0 ? ((dayOf(iso) - start) / span) * 100 : 50);

  const lanes = products.map((product) => {
    const versions = pages.filter((page) => page.data.product === product).sort((a, b) => compareVersions(a.data.version, b.data.version));
    const latestAt = versions.length ? at(versions[versions.length - 1]!.data.date) : 100;
    const stacks = new Map<string, number>();
    let lastLabel = Number.NEGATIVE_INFINITY;
    const dots = versions.map((page, i) => {
      const x = at(page.data.date);
      const stack = stacks.get(page.data.date) ?? 0;
      stacks.set(page.data.date, stack + 1);
      const kind = releaseKind(page.data.version);
      const edge = i === 0 || i === versions.length - 1;
      // The first and the latest are always named; minors in between when there is room.
      const named = edge || (kind === "minor" && x - lastLabel >= LABEL_GAP && latestAt - x >= LABEL_GAP);
      if (named) lastLabel = x;
      return { page, x, stack, kind, edge, named };
    });
    return { product, dots };
  });

  const ticks: { iso: string; x: number }[] = [];
  for (let day = start; day <= start + span; day += 7) {
    const iso = new Date(day * DAY).toISOString().slice(0, 10);
    ticks.push({ iso, x: at(iso) });
  }

  const names = products.map((product) => PRODUCTS[product].name).join(` ${t.and} `);
  return (
    <section className="d-rhy tb-stg" aria-label={t.rhythm(pages.length, names, releaseDate(firstDate), releaseDate(lastDate))}>
      <p className="d-rhy-head">
        <b>{t.since(pages.length, releaseDate(firstDate))}</b>
        <span className="d-gap" />
        <span className="d-lg">
          <i aria-hidden className="d-mo" />
          {t.minor}
        </span>
        <span className="d-lg">
          <i aria-hidden className="d-pt" />
          {t.patch}
        </span>
      </p>
      <div aria-hidden className="d-rhy-plot" data-lanes={lanes.length}>
        {lanes.map((lane) => (
          <div key={lane.product} className="d-rhy-lane">
            <span className="d-rhy-name">{lanes.length > 1 ? PRODUCTS[lane.product].name : null}</span>
            <div className="d-rhy-ax">
              {lane.dots.map((dot) => (
                <span
                  key={dot.page.url}
                  className="d-rhy-d"
                  data-k={dot.kind}
                  data-edge={dot.edge ? "" : undefined}
                  style={{ left: `${dot.x.toFixed(2)}%`, "--d-stack": `${-dot.stack * STACK}px` } as CSSProperties}
                >
                  <i />
                  {dot.named ? <b>{dot.page.data.version}</b> : null}
                </span>
              ))}
            </div>
          </div>
        ))}
        <div className="d-rhy-lane d-rhy-ticks">
          <span className="d-rhy-name" />
          <div className="d-rhy-tk-row">
            {ticks.map((tick, i) => (
              <span key={tick.iso} className="d-rhy-tk" data-odd={i % 2 ? "" : undefined} style={{ left: `${tick.x.toFixed(2)}%` }}>
                {shortDate(tick.iso)}
              </span>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
