/*
 * The numbers behind <Bench> (components/blog/bench.tsx): the scale of its bars, the ticks of its
 * axis and the way a value is written. The server draws with them and the replay counts with
 * them in the browser, so both write every value the same way.
 */

export type BenchScaleKind = "linear" | "log";

/** Where a value sits on the track, from 0 (the start of the axis) to 1 (its end). */
export interface BenchScale {
  kind: BenchScaleKind;
  /** The value at the start of the axis: 0 when linear, a power of ten when log. */
  lo: number;
  /** The value at the end of the axis: the first tick at or past the largest value. */
  hi: number;
}

export interface BenchTick {
  value: number;
  /** 0 to 1 along the track. */
  at: number;
  /** Written under the tick; minor ticks of a log axis have none. */
  label?: string;
}

/** The track position of a value, clamped to the axis. */
export function position(scale: BenchScale, value: number): number {
  if (scale.kind === "log") {
    if (value <= scale.lo) return 0;
    return Math.min(1, Math.log10(value / scale.lo) / Math.log10(scale.hi / scale.lo));
  }
  return Math.min(1, Math.max(0, value / scale.hi));
}

/** 1, 2, 2.5 or 5 times a power of ten: the step that gives about `count` intervals up to `max`. */
function niceStep(max: number, count: number): number {
  const raw = max / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  const nice = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10;
  return nice * power;
}

/** The axis for a set of values: linear from 0, or log over whole decades. */
export function scaleOf(kind: BenchScaleKind, values: number[]): BenchScale {
  const max = Math.max(...values);
  if (kind === "log") {
    const min = Math.min(...values);
    const lo = 10 ** Math.floor(Math.log10(min));
    let hi = 10 ** Math.ceil(Math.log10(max));
    if (hi <= lo) hi = lo * 10;
    return { kind, lo, hi };
  }
  if (max === 0) return { kind, lo: 0, hi: 1 };
  const step = niceStep(max, 5);
  return { kind, lo: 0, hi: Math.ceil(max / step - 1e-9) * step };
}

const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** The ticks of an axis: about five on a linear one, each decade (and its 2 to 9 marks) on a log one. */
export function ticksOf(scale: BenchScale): BenchTick[] {
  if (scale.kind === "log") {
    const ticks: BenchTick[] = [];
    for (let decade = scale.lo; decade <= scale.hi * 1.0001; decade *= 10) {
      ticks.push({ value: decade, at: position(scale, decade), label: COMPACT.format(decade) });
      if (decade >= scale.hi) break;
      for (let k = 2; k <= 9; k++) ticks.push({ value: decade * k, at: position(scale, decade * k) });
    }
    return ticks;
  }
  const step = niceStep(scale.hi, 5);
  const ticks: BenchTick[] = [];
  for (let i = 0; i * step <= scale.hi * 1.0001; i++) {
    const value = Number((i * step).toPrecision(12));
    ticks.push({ value, at: position(scale, value), label: COMPACT.format(value) });
  }
  return ticks;
}

/** How many decimals a value was written with (8.3 has one, 10001 none), so a count keeps them. */
export function decimalsOf(value: number): number {
  const text = String(value);
  const exp = /e-(\d+)$/.exec(text);
  if (exp) return Number(exp[1]) + (text.split("e")[0]!.split(".")[1]?.length ?? 0);
  return text.split(".")[1]?.length ?? 0;
}

const FORMATS = new Map<number, Intl.NumberFormat>();

/** A value with thousands separators and its unit, the unit held to the number by a no-break space. */
export function formatValue(value: number, decimals: number, unit: string): string {
  let format = FORMATS.get(decimals);
  if (!format) {
    format = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    FORMATS.set(decimals, format);
  }
  const number = format.format(value);
  if (!unit) return number;
  return unit === "%" ? `${number}%` : `${number} ${unit}`;
}

/** "6.3x less" or "2.1x more" than the baseline: one decimal under 10, none from there. */
export function ratioOf(value: number, base: number): string {
  if (value === base || base === 0 || value === 0) return value === base ? "same" : "";
  const times = value > base ? value / base : base / value;
  const text = times < 10 ? times.toFixed(1) : Math.round(times).toLocaleString("en-US");
  return `${text}x ${value > base ? "more" : "less"}`;
}
