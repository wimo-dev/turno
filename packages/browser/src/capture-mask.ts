import type { Frame, Locator, Page } from "patchright-core";
import { type FieldKind, type PageField, framedFields } from "./sensitive.js";

/**
 * Page pixels and secrets. Every screenshot Playwright takes of a page in this process (the
 * stock `browser_take_screenshot`, of the page or of one element, and turno's own captures that
 * go through `page.screenshot`) covers the fields that hold a value turno keeps out of results:
 * a password, a one-time code, a card number or another secret field (`sensitive.ts`), and any
 * field whose value the redactor hides (a vault value). Covered with Playwright's own `mask`,
 * whose boxes it draws from its utility world and takes away after the shot. The fields are read
 * as the shot is asked for; a page whose fields cannot be read in `READ_MS` has every input and
 * text area covered instead.
 *
 * With `--strict-captures on` (`TURNO_BROWSER_STRICT_CAPTURES`), a tab a secret went into
 * (`CaptureHolds`) takes no screenshot and makes no PDF until it shows another origin.
 *
 * Not covered: a value the page shows outside an input or text area (a paragraph, a canvas), a
 * PDF (`page.pdf` takes no mask), a video, a trace and the screencast of the live view. A
 * recording's step shot, taken through the Chrome DevTools Protocol, goes through
 * `page.screenshot` when a field is to be covered (`coversNow`).
 */

/** The color of a covered field: the same dark gray in every shot. */
export const COVER_COLOR = "#2b2b2b";

/** How long the read of a page's fields may take before every field of the page is covered. */
const READ_MS = 2_000;

/** What a capture of a page covers, and the strict mode's refusal. */
export interface CaptureCover {
  /** Throws when the capture is refused (`--strict-captures on`). */
  check(page: Page): void;
  /** Whether a field's value is one the redactor hides, whatever its kind. */
  hides(value: string): boolean;
}

/** One covered field, as the note names it. */
export type CoveredKind = FieldKind | "hidden value" | "unread";

interface Registered {
  cover: CaptureCover;
  /** The kinds of the fields the last capture covered; read once by `takeCovered`. */
  last?: CoveredKind[];
}

const pages = new WeakMap<Page, Registered>();
const patched = new WeakSet<object>();

type Shot = (this: unknown, options?: Record<string, unknown>) => Promise<Buffer>;

/** The page of a Playwright `Page` or `Locator` (`locator._frame._page`). */
function pageOf(target: unknown): Page | undefined {
  if (pages.has(target as Page)) return target as Page;
  const frame = (target as { _frame?: { _page?: Page } })._frame;
  return frame?._page;
}

function covered(kinds: CoveredKind[], field: PageField, hides: (v: string) => boolean): boolean {
  if (field.kind) kinds.push(field.kind);
  else if (hides(field.value)) kinds.push("hidden value");
  else return false;
  return true;
}

/** The locators of the fields to cover in `page` now, and their kinds. */
async function toCover(page: Page, cover: CaptureCover): Promise<{ mask: Locator[]; kinds: CoveredKind[] }> {
  const kinds: CoveredKind[] = [];
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, READ_MS, "late");
  });
  const read = await Promise.race([framedFields(page).catch(() => "late" as const), late]).finally(() =>
    clearTimeout(timer),
  );
  if (read === "late") {
    // Unread: every field of every frame, rather than a shot that may show one.
    const mask = page.frames().map((f: Frame) => f.locator("css=input, textarea"));
    return { mask, kinds: ["unread"] };
  }
  const mask: Locator[] = [];
  for (const { frame, fields } of read)
    for (const field of fields)
      if (field.path && covered(kinds, field, (v) => cover.hides(v))) mask.push(frame.locator(`css=${field.path}`));
  return { mask, kinds };
}

/** A screenshot method that covers the fields of a registered page first. */
function covering(original: Shot): Shot {
  return async function (this: unknown, options: Record<string, unknown> = {}) {
    const page = pageOf(this);
    const entry = page ? pages.get(page) : undefined;
    if (!page || !entry) return await original.call(this, options);
    entry.cover.check(page);
    const { mask, kinds } = await toCover(page, entry.cover);
    entry.last = kinds.length ? kinds : undefined;
    if (!mask.length) return await original.call(this, options);
    const given = Array.isArray(options.mask) ? (options.mask as Locator[]) : [];
    return await original.call(this, { ...options, mask: [...given, ...mask], maskColor: COVER_COLOR });
  };
}

/** A PDF method that only asks the strict mode first: a PDF takes no mask. */
function checking(original: Shot): Shot {
  return async function (this: unknown, options?: Record<string, unknown>) {
    const page = pageOf(this);
    const entry = page ? pages.get(page) : undefined;
    if (page && entry) entry.cover.check(page);
    return await original.call(this, options);
  };
}

function patch(proto: Record<string, unknown>, name: string, wrap: (original: Shot) => Shot): void {
  const original = proto[name];
  if (typeof original === "function") proto[name] = wrap(original as Shot);
}

/**
 * Makes every screenshot of `page` cover its fields (and every PDF of it ask `cover.check`).
 * The screenshot methods of Playwright's `Page` and `Locator` classes are wrapped once; a page
 * that was never registered takes its shots as before.
 */
export function coverCaptures(page: Page, cover: CaptureCover): void {
  pages.set(page, { cover });
  const pageProto = Object.getPrototypeOf(page) as Record<string, unknown>;
  if (!patched.has(pageProto)) {
    patched.add(pageProto);
    patch(pageProto, "screenshot", covering);
    patch(pageProto, "pdf", checking);
  }
  // A stand-in page (tests) may have no locators.
  if (typeof (page as { locator?: unknown }).locator !== "function") return;
  const locatorProto = Object.getPrototypeOf(page.locator("css=html")) as Record<string, unknown>;
  if (!patched.has(locatorProto)) {
    patched.add(locatorProto);
    patch(locatorProto, "screenshot", covering);
  }
}

/**
 * Whether a screenshot of `page` would cover a field now: a capture that does not go through
 * Playwright (a recording's step shot, through the Chrome DevTools Protocol) takes it through
 * `page.screenshot` then.
 */
export async function coversNow(page: Page): Promise<boolean> {
  const entry = pages.get(page);
  if (!entry) return false;
  return (await toCover(page, entry.cover)).kinds.length > 0;
}

/** The kinds of the fields the last screenshot of `page` covered, once; undefined when none. */
export function takeCovered(page: Page | undefined): CoveredKind[] | undefined {
  const entry = page ? pages.get(page) : undefined;
  const last = entry?.last;
  if (entry) entry.last = undefined;
  return last;
}

/** The words for each kind, in the order a line lists them. */
const KIND_WORDS: Record<CoveredKind, string> = {
  password: "a password",
  "one-time code": "a one-time code",
  card: "a card number",
  secret: "a secret",
  "hidden value": "a value turno hides from results",
  unread: "a value turno could not read in time",
};
const ORDER = Object.keys(KIND_WORDS) as CoveredKind[];

/** The line a result with a covered image carries. */
export function coveredLine(kinds: readonly CoveredKind[]): string {
  if (kinds.includes("unread"))
    return `The image covers every field of the page: their values could not be read within ${READ_MS / 1000} s, so none shows.`;
  const words = ORDER.filter((k) => kinds.includes(k)).map((k) => KIND_WORDS[k]);
  const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0];
  const n = kinds.length;
  return `The image covers ${n} field${n === 1 ? "" : "s"} that ${n === 1 ? "holds" : "hold"} ${list}, so ${n === 1 ? "its value does" : "their values do"} not show.`;
}

/** Why a strict capture is refused. */
export const STRICT_REFUSAL =
  "turno-browser takes no screenshot or PDF of this tab while it shows the site a secret went into (--strict-captures on). Navigate the tab to another site first, or turn the setting off.";

/**
 * The tabs a secret went into, for `--strict-captures on`: each one, with the origin it showed
 * then, refuses captures while it shows that origin. Another origin releases it for good; a
 * closed tab is forgotten.
 */
export class CaptureHolds {
  private readonly held = new WeakMap<Page, string>();

  mark(page: Page): void {
    const origin = originOf(page.url());
    if (origin) this.held.set(page, origin);
  }

  holds(page: Page): boolean {
    const origin = this.held.get(page);
    if (origin === undefined) return false;
    if (originOf(page.url()) === origin) return true;
    this.held.delete(page);
    return false;
  }
}

function originOf(url: string): string | undefined {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? url : origin;
  } catch {
    return undefined;
  }
}

/** Whether `--strict-captures` is on: the flag wins over `TURNO_BROWSER_STRICT_CAPTURES`; off when neither says. */
export function strictCapturesSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_STRICT_CAPTURES ?? "").trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}
