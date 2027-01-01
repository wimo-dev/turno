/**
 * The TypeScript twin of the widget scan in `native/turno-captcha-core/src/detect.rs`: the same
 * marker table, the same case fold, the same 400 code unit rule and the same kind order.
 *
 * A marker is a substring of `page.toLowerCase()`: `toLowerCase` folds ASCII and leaves every
 * non-ASCII character as it is (the markers are all ASCII, so the fold is the same one Rust
 * applies unit by unit). A page shorter than `MIN_PAGE_UNITS` is still loading and is not read.
 */

import { CAPTCHA_WIDGET_MARKERS } from "../challenge-markers.js";

/** The widgets the scan knows, in the order a page carrying several of them is reported. */
export const KINDS = [
  "turnstile",
  "recaptcha",
  "hcaptcha",
  "friendlycaptcha",
  "geetest",
  "datadome",
  "perimeterx",
] as const;

export type WidgetKind = (typeof KINDS)[number];

/** The shortest string that names a widget and nothing else on an ordinary page. */
const MARKERS = CAPTCHA_WIDGET_MARKERS as readonly { kind: WidgetKind; marker: string }[];

/** A page shorter than this is still loading and is not read. */
export const MIN_PAGE_UNITS = 400;

/** The widget a page holds, or none: the first in `KINDS` order. */
export function scanHtml(html: string): WidgetKind | undefined {
  if (html.length < MIN_PAGE_UNITS) return undefined;
  const lowered = html.toLowerCase();
  let found: WidgetKind | undefined;
  for (const { kind, marker } of MARKERS) {
    if (!lowered.includes(marker)) continue;
    if (found === undefined || KINDS.indexOf(kind) < KINDS.indexOf(found)) found = kind;
  }
  return found;
}
