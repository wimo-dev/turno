import type { CSSProperties, ReactNode } from "react";
import { BenchControls } from "./bench-controls";
import { type BenchScaleKind, decimalsOf, formatValue, position, ratioOf, scaleOf, ticksOf } from "./bench-scale";
import { siteHref } from "@/lib/other-site";
import { isDay } from "@/lib/release-frontmatter";
import { Caption, type FigureSize, sizeOf } from "./figure";
import { blogText } from "./text";

/** One measured result: a bar of the chart and a row of its table. */
export interface BenchRow {
  /** What was measured: a tool, a mode, a step. */
  label: string;
  /** A short line under the label, in mono: a version, a condition. */
  note?: string;
  /** The measured value. Left out, with both `min` and `max`, the row is a range and draws no single point. */
  value?: number;
  /** "best" draws the bar in the accent; "base" is the row the others are compared with, in the neutral tone. */
  tone?: "best" | "base";
  /** The spread of the runs, drawn as a thin whisker over the bar. */
  min?: number;
  max?: number;
}

/** Replaying in real time is worth it up to this long: a longer wait loses the reader. */
const REPLAY_LIMIT_SECONDS = 10;

/**
 * Measured results drawn as data, not as a picture: bars on an axis, the exact values, how they
 * were taken and a table of the same numbers.
 *
 *   <Bench
 *     title="Snapshot size on a GitHub repository page"
 *     unit="tokens"
 *     better="lower"
 *     rows={[
 *       { label: "compact", note: "turno-browser 0.12.1", value: 10001 },
 *       { label: "Playwright's original", note: "@playwright/mcp", value: 21624, tone: "base" },
 *     ]}
 *     method="One snapshot of the same page with each format, counted with the same tokenizer."
 *     env="Apple M3, macOS 27.2.1, Chrome 158"
 *     runs="median of 5"
 *     measured="2026-11-28"
 *     reproduce="https://github.com/wimo-dev/turno-browser/blob/main/BENCHMARKS.md"
 *   />
 *
 * `better` is "lower" or "higher": the best row (or the one marked `tone: "best"`) is in the
 * accent, the baseline (`tone: "base"`) in the neutral tone. `better="none"` is for rows that are parts of one thing and
 * not rivals (what each step of a task costs): no row is the best, unless one is marked. With a baseline, or with exactly two rows, each other value
 * shows how many times it is of the baseline. `scale="log"` is for values that span decades.
 * A row's `min` and `max` draw its spread. A row with `min` and `max` and no `value` is a range
 * (the fastest and the slowest of several pages, say): a bar from one to the other, with no point. With `unit` "ms" or "s" and no value over 10 seconds,
 * the reader can replay the measurement in real time: each bar grows for exactly its value.
 *
 * `method` (one sentence) and `measured` (YYYY-MM-DD) are required: no number without how and
 * when. `env`, `runs`, `reproduce` (a URL), `caption` and `size` are optional. A wrong prop fails
 * the build with the field.
 */
export function Bench({
  title,
  unit,
  better,
  rows,
  scale: scaleKind = "linear",
  method,
  env,
  runs,
  measured,
  reproduce,
  size,
  caption,
  lang = "en",
}: {
  title: string;
  unit: string;
  better: "lower" | "higher" | "none";
  rows: BenchRow[];
  scale?: BenchScaleKind;
  method: string;
  env?: string;
  runs?: string;
  measured: string;
  reproduce?: string;
  size?: FigureSize;
  caption?: ReactNode;
  /** The page's language, for the chart's own words; the blog's MDX components pass it. */
  lang?: string;
}) {
  const t = blogText(lang).figure;
  const layout = sizeOf("Bench", size);
  checkBench({ title, unit, better, rows, scale: scaleKind, method, measured, reproduce });
  // A path to a page that moved (turno's, or one now under /docs/browser) points at where it is.
  const reproduceHref = reproduce ? siteHref(reproduce) : undefined;

  // A range has no value of its own: where one number is needed (the scale, a replay) its end stands in.
  const isRange = rows.map((row) => row.value === undefined);
  const values = rows.map((row) => row.value ?? (row.max as number));
  const points = values.filter((_, i) => !isRange[i]);
  const scale = scaleOf(scaleKind, [...values, ...rows.flatMap((row) => [row.min, row.max]).filter((v) => v !== undefined)]);
  const ticks = ticksOf(scale);
  const decimals = rows.map((row, i) => (isRange[i] ? Math.max(decimalsOf(row.min as number), decimalsOf(row.max as number)) : decimalsOf(values[i]!)));
  const plain = (value: number, d: number) => formatValue(value, d, "");
  const text = rows.map((row, i) =>
    isRange[i] ? `${plain(row.min as number, decimals[i]!)} ${t.rangeTo} ${formatValue(row.max as number, decimals[i]!, unit)}` : formatValue(values[i]!, decimals[i]!, unit),
  );
  // The value column is as wide as its longest value, so a replay that counts up does not move it.
  const valueWidth = Math.max(...text.map((t) => t.length));

  // The best row: marked by hand, or the lowest or highest value.
  const marked = rows.some((row) => row.tone === "best");
  const target = better === "lower" ? Math.min(...points) : Math.max(...points);
  const isBest = rows.map((row) => (marked ? row.tone === "best" : better !== "none" && row.value === target && row.tone !== "base"));
  // The baseline: marked by hand or, with two rows, the one that is not the best. A range has no
  // single value to compare with, so it is never the baseline.
  let base = rows.findIndex((row) => row.tone === "base");
  if (base === -1 && rows.length === 2 && isBest.filter(Boolean).length === 1) {
    const other = isBest.indexOf(false);
    if (rows[other]!.value !== undefined) base = other;
  }
  const ratios = rows.map((row, i) => (base === -1 || i === base || row.value === undefined ? undefined : ratioOf(row.value, rows[base]!.value as number)));
  const spread = rows.some((row, i) => !isRange[i] && (row.min !== undefined || row.max !== undefined));

  // The long name of a unit, for the line under the title and the head of the table.
  const unitName = t.units[unit] ?? unit;
  const seconds = unit === "s" ? Math.max(...values) : unit === "ms" ? Math.max(...values) / 1000 : Number.POSITIVE_INFINITY;
  const replay = seconds <= REPLAY_LIMIT_SECONDS;
  const tableUnit = unitName.charAt(0).toUpperCase() + unitName.slice(1);
  // The legend names the two tones when the chart has both: the baseline and the best result.
  const best = isBest.indexOf(true);
  const legend = base !== -1 && best !== -1 ? { base: rows[base]!.label, best: rows[best]!.label } : undefined;

  return (
    <figure
      className="b-bench b-fig not-prose"
      data-width={layout}
      data-ratio={base === -1 ? undefined : ""}
      style={{ "--b-value-width": `${valueWidth}ch` } as CSSProperties}
    >
      <div className="b-fh">
        <b>{title}</b>
        {legend ? (
          <>
            <span className="b-lg">
              <i className="b-c0" />
              {legend.base}
            </span>
            <span className="b-lg">
              <i className="b-c1" />
              {legend.best}
            </span>
          </>
        ) : null}
        <span className="b-fh-gap" />
        <span>
          {unitName} · {scale.kind === "log" ? t.logScale : t.oneScale}
          {better === "none" ? "" : ` · ${t.better(better)}`}
        </span>
      </div>

      {/* The chart is the drawing of the table below, which is what assistive technology reads. */}
      <div className="b-bench-chart" aria-hidden>
        <ol className="b-bench-rows">
          {rows.map((row, i) => {
            const tone = isBest[i] ? "best" : i === base ? "base" : undefined;
            const style = {
              "--b-i": i,
              "--b-v": position(scale, values[i]!),
              "--b-lo": position(scale, row.min ?? values[i]!),
              "--b-hi": position(scale, row.max ?? values[i]!),
            } as CSSProperties;
            return (
              <li key={`${row.label}-${i}`} className="b-bench-row" data-tone={tone} data-range={isRange[i] ? "" : undefined} style={style}>
                <span className="b-bench-label">
                  <span className="b-bench-name">{row.label}</span>
                  {row.note ? <span className="b-bench-note">{row.note}</span> : null}
                </span>
                <span className="b-bench-track">
                  <span className="b-bench-bar" />
                  {!isRange[i] && (row.min !== undefined || row.max !== undefined) ? <span className="b-bench-spread" /> : null}
                  <span className="b-bench-x">
                    <b className="b-bench-value">{text[i]}</b>
                    {base === -1 ? null : <span className="b-bench-ratio">{i === base ? t.baseline : ratios[i]}</span>}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
        <div className="b-bench-axis">
          <span className="b-bench-ticks">
            {ticks.map((tick) => (
              <span
                key={tick.value}
                className="b-bench-tick"
                data-minor={tick.label === undefined ? "" : undefined}
                data-edge={tick.at < 1e-9 ? "start" : tick.at > 1 - 1e-9 ? "end" : undefined}
                style={{ "--b-at": tick.at } as CSSProperties}
              >
                {tick.label === undefined ? null : <span>{tick.label}</span>}
              </span>
            ))}
          </span>
        </div>
      </div>

      <div className="b-bench-data">
        <table className="b-bench-table">
          <caption>
            {t.inUnit(title, unitName)}
            {better === "none" ? "" : `, ${t.better(better)}`}
          </caption>
          <thead>
            <tr>
              <th scope="col">{t.result}</th>
              <th scope="col" data-num="">
                {tableUnit}
              </th>
              {base === -1 ? null : <th scope="col">{t.vsBaseline}</th>}
              {spread ? (
                <>
                  <th scope="col" data-num="">
                    {t.min}
                  </th>
                  <th scope="col" data-num="">
                    {t.max}
                  </th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={`${row.label}-${i}`} data-tone={isBest[i] ? "best" : undefined}>
                <th scope="row">
                  {row.label}
                  {row.note ? <span className="b-bench-note">{row.note}</span> : null}
                </th>
                <td data-num="">
                  {isRange[i] ? `${plain(row.min as number, decimals[i]!)} ${t.rangeTo} ${plain(row.max as number, decimals[i]!)}` : plain(values[i]!, decimals[i]!)}
                </td>
                {base === -1 ? null : <td>{i === base ? t.baseline : ratios[i]}</td>}
                {spread ? (
                  <>
                    <td data-num="">{isRange[i] || row.min === undefined ? "" : plain(row.min, decimalsOf(row.min))}</td>
                    <td data-num="">{isRange[i] || row.max === undefined ? "" : plain(row.max, decimalsOf(row.max))}</td>
                  </>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* How and when, under the chart: the method, then the facts. */}
      <div className="b-bench-foot">
        <p className="b-bench-method">{method}</p>
        <div className="b-bench-facts">
          <span className="b-bench-fact">
            {blogText(lang).measured} <time dateTime={measured}>{measured}</time>
          </span>
          {runs ? <span className="b-bench-fact">{runs}</span> : null}
          {env ? <span className="b-bench-fact">{env}</span> : null}
        </div>
        <div className="b-bench-actions">
          <BenchControls replay={replay} values={values} texts={text} decimals={decimals} unit={unit} scale={scale} labels={{ replay: t.replay, stop: t.stop, viewData: t.viewData, viewChart: t.viewChart }} />
          {reproduceHref ? (
            <a className="tb-fb b-fig-btn" href={reproduceHref} target={reproduceHref.startsWith("/") ? undefined : "_blank"} rel="noreferrer noopener">
              {t.reproduce}
              <span aria-hidden>↗</span>
            </a>
          ) : null}
        </div>
      </div>
      <Caption>{caption}</Caption>
    </figure>
  );
}

/** The checks of a <Bench>, each failing with the field it names, so a post cannot draw a wrong chart. */
function checkBench(props: {
  title: unknown;
  unit: unknown;
  better: unknown;
  rows: unknown;
  scale: unknown;
  method: unknown;
  measured: unknown;
  reproduce: unknown;
}) {
  const { title, unit, better, rows, scale, method, measured, reproduce } = props;
  const which = typeof title === "string" && title ? `<Bench title="${title}">` : "<Bench>";
  const fail = (message: string): never => {
    throw new Error(`${which} ${message}`);
  };
  if (typeof title !== "string" || !title.trim()) fail("title is required");
  if (typeof unit !== "string" || !unit.trim()) fail('unit is required, like "ms", "s" or "tokens"');
  if (better !== "lower" && better !== "higher" && better !== "none") fail(`better must be "lower", "higher" or "none", got ${JSON.stringify(better)}`);
  if (scale !== "linear" && scale !== "log") fail(`scale must be "linear" or "log", got ${JSON.stringify(scale)}`);
  if (typeof method !== "string" || !method.trim()) fail("method is required: one sentence on how the numbers were taken");
  if (typeof measured !== "string" || !isDay(measured)) fail(`measured must be a real day, the day of the numbers, YYYY-MM-DD, got ${JSON.stringify(measured)}`);
  if (reproduce !== undefined && (typeof reproduce !== "string" || !/^(https:\/\/|\/)\S+$/.test(reproduce))) {
    fail(`reproduce must be an https:// URL or a path on this site, got ${JSON.stringify(reproduce)}`);
  }
  if (!Array.isArray(rows) || rows.length === 0) fail("rows is empty: a chart needs at least one result");
  for (const [i, row] of (rows as BenchRow[]).entries()) {
    const at = `rows[${i}]`;
    if (!row || typeof row !== "object") fail(`${at} must be { label, value }`);
    if (typeof row.label !== "string" || !row.label.trim()) fail(`${at}.label is required`);
    const number = (field: "value" | "min" | "max", v: unknown) => {
      if (typeof v !== "number" || !Number.isFinite(v)) fail(`${at}.${field} must be a finite number, got ${JSON.stringify(v)}`);
      if (scale === "log" && (v as number) <= 0) fail(`${at}.${field} is ${v as number}: a log scale cannot draw 0 or less`);
      if ((v as number) < 0) fail(`${at}.${field} is ${v as number}: bars start at 0`);
    };
    if (row.min !== undefined) number("min", row.min);
    if (row.max !== undefined) number("max", row.max);
    if (row.tone !== undefined && row.tone !== "best" && row.tone !== "base") fail(`${at}.tone must be "best" or "base", got ${JSON.stringify(row.tone)}`);
    if (row.value === undefined) {
      // A range: both ends, no point, and nothing to compare it with.
      if (row.min === undefined || row.max === undefined) fail(`${at} needs a value, or both min and max for a range`);
      if ((row.min as number) > (row.max as number)) fail(`${at}.min (${row.min}) is above its max (${row.max})`);
      if (row.tone !== undefined) fail(`${at} is a range, which cannot be the best row or the baseline`);
      continue;
    }
    number("value", row.value);
    if (row.min !== undefined && row.min > row.value) fail(`${at}.min (${row.min}) is above its value (${row.value})`);
    if (row.max !== undefined && row.max < row.value) fail(`${at}.max (${row.max}) is below its value (${row.value})`);
  }
  if ((rows as BenchRow[]).every((row) => row.value === undefined) && better !== "none") fail('has only ranges: use better="none"');
  if ((rows as BenchRow[]).filter((row) => row.tone === "base").length > 1) fail('marks more than one row tone: "base"');
}
