import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { Browser, BrowserContext, Frame, Locator, Page } from "patchright-core";
import { type FieldKind, fieldKind } from "./sensitive.js";

/**
 * Page pixels and secrets. Every screenshot Playwright takes of a page of a registered browser
 * (the stock `browser_take_screenshot`, of the page or of one element, and turno's own captures
 * that go through `page.screenshot`) covers the fields that hold a value turno keeps out of
 * results: a password, a one-time code, a card number (by its name or by its digits) or another
 * secret field (`sensitive.ts`), and any field, a button's label included, whose value the
 * redactor hides (a vault value).
 *
 * Nothing is drawn in the page. Just before the shot, each frame's fields and their boxes are read
 * from the frame's isolated world; the shot is taken as asked; then the boxes are painted over
 * the image's bytes here, before the image is returned or written. A frame whose fields cannot be
 * read within `READ_MS` has its whole area covered, and a main frame that cannot be read gets no
 * screenshot. A frame with more filled fields than `MAX_VALUES` has every one of them covered.
 *
 * With `--strict-captures on` (`TURNO_BROWSER_STRICT_CAPTURES`), a tab a secret went into
 * (`CaptureHolds`) takes no screenshot and makes no PDF until it shows another origin; a
 * recording's step shot asks the same (`captureRefusal`).
 *
 * Not covered: a value the page shows outside an input, a text area or a select (a paragraph, an
 * editable element, a canvas, a closed shadow root), a field that appears or moves between the
 * read and the shot, a PDF, a video, a trace, the screencast of the live view, and captures that
 * do not go through these two methods (`ElementHandle.screenshot` or a DevTools session in
 * arbitrary code). A recording's step shot, taken through the Chrome DevTools Protocol, goes
 * through `page.screenshot` when anything is to be covered (`capturesPlainly`).
 */

/** The color of a covered field: the same dark gray in every shot. */
export const COVER_COLOR = "#2b2b2b";
const COVER_RGB = [0x2b, 0x2b, 0x2b] as const;

/** How long the read of a page's fields may take before what was not read is covered whole. */
const READ_MS = 2_000;
/** Filled fields of one frame whose values are checked; past it every filled field is covered. */
const MAX_VALUES = 1_000;
/** Filled fields of one frame whose boxes are read; past it the whole frame is covered. */
const MAX_BOXES = 20_000;

/** What a capture of a page covers, and the strict mode's refusal. */
export interface CaptureCover {
  /** Throws when the capture is refused (`--strict-captures on`). */
  check(page: Page): void;
  /** Whether a field's value is one the redactor hides, whatever its kind. */
  hides(value: string): boolean;
  /**
   * False with `--capture-cover off`: the image is returned as taken, nothing is read before it,
   * and only `check` runs.
   */
  paints?: boolean;
}

/**
 * One covered area, as the note names it: a field of a kind, a field whose value was not checked
 * (`MAX_VALUES`), or a whole frame that could not be read.
 */
export type CoveredKind = FieldKind | "hidden value" | "unchecked" | "frame";

/** Why a screenshot of a page whose main frame could not be read is refused. */
export const UNREAD_REFUSAL =
  "turno-browser takes no screenshot of this tab now: it could not read the page's fields within 2 s, so it cannot cover them. Try again once the page answers.";

/** Why a screenshot whose covers could not be placed is refused. */
const PLACE_REFUSAL =
  "turno-browser takes no screenshot of this tab now: the page changed size while it was taken, so the fields to cover could not be placed. Try again.";

const pages = new WeakMap<Page, CaptureCover>();
const contexts = new WeakMap<BrowserContext, CaptureCover>();
const browsers = new WeakMap<Browser, CaptureCover>();
const lastCovered = new WeakMap<Page, CoveredKind[]>();
const patched = new WeakSet<object>();

/** The cover of a page: its own, its context's, or its browser's (a context opened later, a popup). */
function coverOf(page: Page): CaptureCover | undefined {
  const own = pages.get(page);
  if (own) return own;
  const context = contextOf(page);
  if (!context) return undefined;
  const browser = browserOf(context);
  return contexts.get(context) ?? (browser ? browsers.get(browser) : undefined);
}

/** A page's context, and a context's browser; undefined for a stand-in without them (tests). */
function contextOf(page: Page): BrowserContext | undefined {
  return typeof page.context === "function" ? page.context() : undefined;
}
function browserOf(context: BrowserContext): Browser | undefined {
  return typeof context.browser === "function" ? (context.browser() ?? undefined) : undefined;
}

/** An area in CSS pixels. */
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What one frame says about its filled fields, read from its isolated world. */
interface FrameRead {
  fields: { b: [number, number, number, number]; v?: string; t?: string; a?: string; n?: string; i?: string }[];
  /** More filled fields than `MAX_VALUES`: the ones past it carry no value. */
  unchecked: boolean;
  /** More filled fields than `MAX_BOXES`. */
  overflow: boolean;
  root: [number, number, number, number];
  view: [number, number];
  scroll: [number, number];
  doc: [number, number];
  dpr: number;
}

/** Runs in each frame (an isolated world): the filled fields, their boxes, and the frame's geometry. */
function readFields([maxValues, maxBoxes]: [number, number]): FrameRead {
  const fields: FrameRead["fields"] = [];
  let filled = 0;
  let overflow = false;
  // A checkbox, a radio, a file, a range and a color show no text of their value.
  const silent = new Set(["hidden", "checkbox", "radio", "file", "range", "color", "image"]);
  const shownValue = (el: Element): string => {
    if (el instanceof HTMLSelectElement)
      return Array.from(el.selectedOptions)
        .map((o) => o.text)
        .join(" ");
    if (el instanceof HTMLInputElement) return silent.has(el.type.toLowerCase()) ? "" : el.value;
    return el instanceof HTMLTextAreaElement ? el.value : "";
  };
  const walk = (root: Document | ShadowRoot): void => {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (overflow) return;
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && el.tagName !== "SELECT") continue;
      const value = shownValue(el);
      if (!value) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      filled++;
      if (filled > maxBoxes) {
        overflow = true;
        return;
      }
      const b: [number, number, number, number] = [r.x, r.y, r.width, r.height];
      if (filled > maxValues) {
        fields.push({ b });
        continue;
      }
      const input = el as HTMLInputElement;
      fields.push({
        b,
        v: value,
        t: el.tagName === "INPUT" ? (input.type || "").toLowerCase() : el.tagName.toLowerCase(),
        a: el.getAttribute("autocomplete") ?? "",
        n: el.getAttribute("name") ?? "",
        i: el.id,
      });
    }
  };
  walk(document);
  const html = document.documentElement;
  const body = document.body;
  const r = html.getBoundingClientRect();
  // The size Playwright gives a full-page shot.
  const doc: [number, number] = [
    Math.max(html.scrollWidth, html.offsetWidth, html.clientWidth, body?.scrollWidth ?? 0, body?.offsetWidth ?? 0),
    Math.max(html.scrollHeight, html.offsetHeight, html.clientHeight, body?.scrollHeight ?? 0, body?.offsetHeight ?? 0),
  ];
  return {
    fields,
    unchecked: filled > maxValues,
    overflow,
    root: [r.x, r.y, r.width, r.height],
    view: [innerWidth, innerHeight],
    scroll: [scrollX, scrollY],
    doc,
    dpr: devicePixelRatio,
  };
}

/** Whether `value` reads as a card number: 13 to 19 digits, spaces or dashes between, that pass Luhn. */
export function cardDigits(value: string): boolean {
  if (!/^[\d][\d -]*$/.test(value.trim())) return false;
  const digits = value.replace(/[ -]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

function kindOf(field: FrameRead["fields"][number], hides: (v: string) => boolean): CoveredKind | undefined {
  if (field.v === undefined) return "unchecked";
  const button = field.t === "button" || field.t === "submit" || field.t === "reset";
  const named = button
    ? undefined
    : fieldKind({ type: field.t ?? "", autocomplete: field.a ?? "", name: field.n ?? "", id: field.i ?? "" });
  if (named) return named;
  if (cardDigits(field.v)) return "card";
  return hides(field.v) ? "hidden value" : undefined;
}

type Outcome<T> = { ok: true; value: T } | { ok: false };

/** `promise`, or a failure when it rejects or has not settled by `deadline`. */
async function by<T>(promise: Promise<T>, deadline: number): Promise<Outcome<T>> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Outcome<T>>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), { ok: false });
  });
  try {
    // A late answer, or a late failure, settles nothing more.
    const settled = promise.then(
      (value): Outcome<T> => ({ ok: true, value }),
      (): Outcome<T> => ({ ok: false }),
    );
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What to cover in a page now, in CSS pixels of its main frame's viewport, and the main frame's geometry. */
interface Plan {
  covers: { box: Box; kind: CoveredKind }[];
  main: FrameRead;
}

const box4 = (b: [number, number, number, number]): Box => ({ x: b[0], y: b[1], w: b[2], h: b[3] });

function intersect(a: Box, b: Box | undefined): Box | undefined {
  if (!b) return a;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : undefined;
}

/**
 * Reads every frame of `page` and works out what to cover. Throws `UNREAD_REFUSAL` when the main
 * frame cannot be read, or a child frame that could not be read has no known box.
 */
async function planOf(page: Page, cover: CaptureCover): Promise<Plan> {
  const deadline = Date.now() + READ_MS;
  const main = page.mainFrame();
  const frames = page.frames();
  const read = (frame: Frame) => frame.evaluate(readFields, [MAX_VALUES, MAX_BOXES] as [number, number]);
  // A child frame's content box in the main frame's viewport, through the box Chrome gives its
  // root element (`boundingBox` reads it from the browser, not from the page's scripts).
  const placed = (frame: Frame) => frame.locator("css=:root").boundingBox({ timeout: READ_MS });
  const reads = new Map<Frame, Outcome<FrameRead>>();
  await Promise.all(
    frames.map(async (frame) => {
      reads.set(frame, await by(read(frame), deadline));
    }),
  );
  // Read only for a frame with something to cover, or with such a frame inside it.
  const roots = new Map<Frame, Promise<Outcome<{ x: number; y: number; width: number; height: number } | null>>>();
  const rootOf = (frame: Frame) => {
    const known = roots.get(frame);
    if (known) return known;
    const got = by(placed(frame), Date.now() + READ_MS);
    roots.set(frame, got);
    return got;
  };
  const mainRead = reads.get(main);
  if (!mainRead?.ok) throw new Error(UNREAD_REFUSAL);
  const covers: Plan["covers"] = [];
  // Each frame's mapping into the main viewport, and the part of it that shows.
  const maps = new Map<Frame, { x: number; y: number; k: number; clip?: Box }>([[main, { x: 0, y: 0, k: 1 }]]);
  const mapOf = async (frame: Frame): Promise<{ x: number; y: number; k: number; clip?: Box } | "whole" | "none"> => {
    const known = maps.get(frame);
    if (known) return known;
    const parent = frame.parentFrame();
    const parentMap = parent ? await mapOf(parent) : "none";
    if (parentMap === "none") return "none";
    if (parentMap === "whole") return "whole";
    const got = reads.get(frame);
    if (!got?.ok) return "whole";
    const root = await rootOf(frame);
    if (!root.ok) return "whole";
    // No box: the frame is not rendered (a hidden frame element).
    if (!root.value) return "none";
    const [rx, ry, rw] = got.value.root;
    const k = rw > 0 ? root.value.width / rw : 1;
    const x = root.value.x - rx * k;
    const y = root.value.y - ry * k;
    const view = { x, y, w: got.value.view[0] * k, h: got.value.view[1] * k };
    const clip = intersect(view, parentMap.clip);
    if (!clip) return "none";
    const map = { x, y, k, clip };
    maps.set(frame, map);
    return map;
  };
  const wholeFrames = new Set<Frame>();
  for (const frame of frames) {
    if (frame.isDetached()) continue;
    const got = reads.get(frame);
    // Over `MAX_VALUES` filled fields: every one of them is covered, checked or not.
    const fields =
      got?.ok && !got.value.overflow
        ? got.value.fields.flatMap((field) => {
            const kind = got.value.unchecked ? "unchecked" : kindOf(field, (v) => cover.hides(v));
            return kind ? [{ b: box4(field.b), kind }] : [];
          })
        : undefined;
    if (fields && !fields.length) continue;
    const map = await mapOf(frame);
    if (map === "none") continue;
    if (map === "whole" || !fields) {
      wholeFrames.add(frame);
      continue;
    }
    for (const { b, kind } of fields) {
      const box = intersect(
        { x: map.x + b.x * map.k, y: map.y + b.y * map.k, w: b.w * map.k, h: b.h * map.k },
        map.clip,
      );
      if (box) covers.push({ box, kind });
    }
  }
  // A frame that could not be read or placed: its element's box, as the browser gives it.
  for (const frame of wholeFrames) {
    if ([...wholeFrames].some((f) => f !== frame && isAncestor(f, frame))) continue;
    const el = await by(
      frame.frameElement().then((h) => h.boundingBox()),
      Date.now() + READ_MS,
    );
    if (!el.ok) {
      if (frame.isDetached()) continue;
      throw new Error(UNREAD_REFUSAL);
    }
    // No box: the frame element is not rendered.
    if (!el.value) continue;
    const parent = frame.parentFrame();
    const parentMap = parent ? maps.get(parent) : undefined;
    const box = intersect({ x: el.value.x, y: el.value.y, w: el.value.width, h: el.value.height }, parentMap?.clip);
    if (box) covers.push({ box, kind: "frame" });
  }
  return { covers, main: mainRead.value };
}

function isAncestor(a: Frame, b: Frame): boolean {
  for (let f = b.parentFrame(); f; f = f.parentFrame()) if (f === a) return true;
  return false;
}

interface Codecs {
  PNG: {
    sync: {
      read(b: Buffer): { width: number; height: number; data: Buffer };
      write(p: { width: number; height: number; data: Buffer }): Buffer;
    };
  };
  jpegjs: {
    decode(b: Buffer, o?: Record<string, unknown>): { width: number; height: number; data: Uint8Array };
    encode(p: { width: number; height: number; data: Uint8Array }, quality?: number): { data: Buffer };
  };
}
let codecs: Codecs | undefined;
/** Playwright's own image codecs (pngjs and jpeg-js, bundled in `patchright-core`). */
function codec(): Codecs {
  codecs ??= createRequire(import.meta.url)("patchright-core/lib/utilsBundle") as Codecs;
  return codecs;
}

/** A PNG's or a JPEG's size, from its header. */
function sizeOf(image: Buffer): { width: number; height: number } | undefined {
  if (image.length > 24 && image.readUInt32BE(0) === 0x89504e47)
    return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  if (image[0] !== 0xff || image[1] !== 0xd8) return undefined;
  for (let i = 2; i + 9 < image.length; ) {
    if (image[i] !== 0xff) return undefined;
    const marker = image[i + 1]!;
    // A start of frame (baseline, progressive, ...): not DHT (c4), JPG (c8) or DAC (cc).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { height: image.readUInt16BE(i + 5), width: image.readUInt16BE(i + 7) };
    i += 2 + image.readUInt16BE(i + 2);
  }
  return undefined;
}

/** The image with `boxes` (image pixels) painted over, and its size. */
function painted(
  image: Buffer,
  boxes: Box[],
  quality: number | undefined,
): { image: Buffer; width: number; height: number } {
  const jpeg = image[0] === 0xff && image[1] === 0xd8;
  const size = boxes.length ? undefined : sizeOf(image);
  if (size) return { image, ...size };
  const { PNG, jpegjs } = codec();
  const raw = jpeg ? jpegjs.decode(image, { useTArray: true, formatAsRGBA: true }) : PNG.sync.read(image);
  const { width, height, data } = raw;
  if (!boxes.length) return { image, width, height };
  for (const b of boxes) {
    // A pixel more on each side: a field's edge falls between pixels.
    const x0 = Math.max(0, Math.floor(b.x) - 1);
    const y0 = Math.max(0, Math.floor(b.y) - 1);
    const x1 = Math.min(width, Math.ceil(b.x + b.w) + 1);
    const y1 = Math.min(height, Math.ceil(b.y + b.h) + 1);
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        data[i] = COVER_RGB[0];
        data[i + 1] = COVER_RGB[1];
        data[i + 2] = COVER_RGB[2];
        data[i + 3] = 255;
      }
  }
  const out = jpeg
    ? jpegjs.encode({ width, height, data }, quality ?? 80).data
    : PNG.sync.write({ width, height, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) });
  return { image: Buffer.from(out), width, height };
}

type Shot = (this: unknown, options?: Record<string, unknown>) => Promise<Buffer>;
type ShotOptions = Record<string, unknown> & {
  path?: string;
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number };
  scale?: string;
  quality?: number;
  timeout?: number;
};

/** Whether `this` is a `Locator` (its screenshot is of one element). */
function isLocator(target: unknown): target is Locator {
  return typeof (target as Locator).boundingBox === "function" && typeof (target as Page).mainFrame !== "function";
}

/** One shot, measured, taken and painted; `undefined` when the image's size says the page moved. */
async function coveredShot(
  target: unknown,
  original: Shot,
  page: Page,
  cover: CaptureCover,
  options: ShotOptions,
): Promise<{ image: Buffer; kinds: CoveredKind[] } | undefined> {
  const element = isLocator(target);
  if (element) await target.scrollIntoViewIfNeeded(options.timeout === undefined ? {} : { timeout: options.timeout });
  const plan = await planOf(page, cover);
  const s = options.scale === "css" ? 1 : plan.main.dpr;
  // Where the image starts, and how big it is, in CSS pixels of the main viewport.
  let area: Box;
  if (element) {
    const b = await target.boundingBox(options.timeout === undefined ? {} : { timeout: options.timeout });
    if (!b) return undefined;
    // As Playwright cuts it: the enclosing whole pixels.
    const x = Math.floor(b.x);
    const y = Math.floor(b.y);
    area = { x, y, w: Math.ceil(b.x + b.width) - x, h: Math.ceil(b.y + b.height) - y };
  } else if (options.fullPage) {
    const [sx, sy] = plan.main.scroll;
    const [dw, dh] = plan.main.doc;
    area = options.clip
      ? { x: options.clip.x - sx, y: options.clip.y - sy, w: options.clip.width, h: options.clip.height }
      : { x: -sx, y: -sy, w: dw, h: dh };
  } else {
    const [vw, vh] = plan.main.view;
    area = intersect(
      options.clip
        ? { x: options.clip.x, y: options.clip.y, w: options.clip.width, h: options.clip.height }
        : { x: 0, y: 0, w: vw, h: vh },
      { x: 0, y: 0, w: vw, h: vh },
    ) ?? { x: 0, y: 0, w: 0, h: 0 };
  }
  const { path, ...rest } = options;
  const shot = await original.call(target, rest);
  const inImage = plan.covers.filter((c) => intersect(c.box, area));
  const boxes = inImage.map(({ box }) => ({
    x: (box.x - area.x) * s,
    y: (box.y - area.y) * s,
    w: box.w * s,
    h: box.h * s,
  }));
  const out = painted(shot, boxes, options.quality);
  // The image's size against the area read: off by more than rounding means the page moved.
  const slack = 2 * s + 1;
  if (Math.abs(out.width - area.w * s) > slack || Math.abs(out.height - area.h * s) > slack) return undefined;
  if (path) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, out.image);
  }
  return { image: out.image, kinds: inImage.map((c) => c.kind) };
}

/** A screenshot method that covers the fields of a registered page's image. */
function covering(original: Shot): Shot {
  return async function (this: unknown, options: ShotOptions = {}) {
    const page = isLocator(this) ? this.page() : (this as Page);
    const cover = coverOf(page);
    if (!cover) return await original.call(this, options);
    cover.check(page);
    lastCovered.delete(page);
    if (cover.paints === false) return await original.call(this, options);
    // A second try when the page changed size between the read and the shot.
    const done =
      (await coveredShot(this, original, page, cover, options)) ??
      (await coveredShot(this, original, page, cover, options));
    if (!done) throw new Error(PLACE_REFUSAL);
    if (done.kinds.length) lastCovered.set(page, done.kinds);
    return done.image;
  };
}

/** A PDF method that only asks the strict mode first: a PDF is not covered. */
function checking(original: Shot): Shot {
  return async function (this: unknown, options?: Record<string, unknown>) {
    const page = this as Page;
    coverOf(page)?.check(page);
    return await original.call(this, options);
  };
}

function patch(proto: Record<string, unknown>, name: string, wrap: (original: Shot) => Shot): void {
  if (patched.has(proto) || proto === Object.prototype) return;
  const original = proto[name];
  if (typeof original === "function") proto[name] = wrap(original as Shot);
}

/**
 * Makes every screenshot of `page`, and of every other page of its context and browser (a
 * context opened later, a popup), cover its fields, and every PDF of them ask `cover.check`.
 * The screenshot methods of Playwright's `Page` and `Locator` classes are wrapped once; a page
 * of a browser that was never registered takes its shots as before.
 */
export function coverCaptures(page: Page, cover: CaptureCover): void {
  pages.set(page, cover);
  const context = contextOf(page);
  if (context && !contexts.has(context)) contexts.set(context, cover);
  const browser = context ? browserOf(context) : undefined;
  if (browser && !browsers.has(browser)) browsers.set(browser, cover);
  const pageProto = Object.getPrototypeOf(page) as Record<string, unknown>;
  if (!patched.has(pageProto)) {
    patch(pageProto, "screenshot", covering);
    patch(pageProto, "pdf", checking);
    patched.add(pageProto);
  }
  // A stand-in page (tests) may have no locators.
  if (typeof (page as { locator?: unknown }).locator !== "function") return;
  const locatorProto = Object.getPrototypeOf(page.locator("css=html")) as Record<string, unknown>;
  if (!patched.has(locatorProto)) {
    patch(locatorProto, "screenshot", covering);
    patched.add(locatorProto);
  }
}

/** The strict mode's refusal of a capture of `page` now, or undefined. */
export function captureRefusal(page: Page): string | undefined {
  try {
    coverOf(page)?.check(page);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Whether a capture of `page` that does not go through Playwright (a recording's step shot,
 * through the Chrome DevTools Protocol) may show it as it is: false when a field is to be
 * covered, a frame could not be read, or the page is registered and could not be read at all.
 */
export async function capturesPlainly(page: Page): Promise<boolean> {
  const cover = coverOf(page);
  if (!cover || cover.paints === false) return true;
  try {
    return (await planOf(page, cover)).covers.length === 0;
  } catch {
    return false;
  }
}

/** The kinds of what the last screenshot of `page` covered, once; undefined when none. */
export function takeCovered(page: Page | undefined): CoveredKind[] | undefined {
  if (!page) return undefined;
  const last = lastCovered.get(page);
  lastCovered.delete(page);
  return last;
}

/** The words for each kind of field, in the order a line lists them. */
const KIND_WORDS: Record<Exclude<CoveredKind, "frame">, string> = {
  password: "a password",
  "one-time code": "a one-time code",
  card: "a card number",
  secret: "a secret",
  "hidden value": "a value turno hides from results",
  unchecked: `a value turno did not check (the frame has over ${MAX_VALUES} filled fields)`,
};
const ORDER = Object.keys(KIND_WORDS) as Exclude<CoveredKind, "frame">[];

/** The line a result with a covered image carries. */
export function coveredLine(kinds: readonly CoveredKind[]): string {
  const fields = kinds.filter((k) => k !== "frame");
  const frames = kinds.length - fields.length;
  const parts: string[] = [];
  if (fields.length) {
    const words = ORDER.filter((k) => fields.includes(k)).map((k) => KIND_WORDS[k]);
    const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0];
    const n = fields.length;
    parts.push(`${n} field${n === 1 ? "" : "s"} that ${n === 1 ? "holds" : "hold"} ${list}`);
  }
  if (frames)
    parts.push(
      `${frames === 1 ? "a frame" : `${frames} frames`} whose fields could not be read within ${READ_MS / 1000} s`,
    );
  const one = !frames && fields.length === 1;
  return `The image covers ${parts.join(" and ")}, so ${one ? "its value does" : "their values do"} not show.`;
}

/** Why a strict capture is refused. */
export const STRICT_REFUSAL =
  "turno-browser takes no screenshot or PDF of this tab while it shows the origin a secret went into (--strict-captures on). Navigate the tab to another origin first, or turn the setting off.";

/** The origin a tab is held to: a tuple origin, an opaque one, or one not known yet. */
type Held = { origin: string } | { origin: "opaque" | "unknown" };

/**
 * The tabs a secret went into, for `--strict-captures on`: each one refuses captures until its
 * main frame navigates to another origin (the port counts), which releases it for good. The
 * origin is the effective one: a blank page that inherited its opener's origin is held to it. A
 * navigation whose origin cannot be told from its URL (a blank page, a `data:` URL, a fragment)
 * keeps the hold, and so does a tab whose origin could not be read. A closed tab is forgotten.
 */
export class CaptureHolds {
  private readonly held = new WeakMap<Page, Held & { navigations: number }>();
  private readonly listening = new WeakSet<Page>();

  mark(page: Page): void {
    const origin = tupleOrigin(page.url());
    const known = this.held.get(page);
    if (known && (known.origin === origin || known.origin === "unknown")) return;
    const entry: Held & { navigations: number } = { origin: origin ?? "unknown", navigations: 0 };
    this.held.set(page, entry);
    if (!this.listening.has(page)) {
      this.listening.add(page);
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) this.navigated(page, frame.url());
      });
    }
    if (origin) return;
    // A blank page's origin is its creator's: read from the page itself, unless it navigated since.
    void Promise.resolve()
      .then(() => page.mainFrame().evaluate(() => self.origin))
      .then((effective) => {
        if (this.held.get(page) !== entry || entry.navigations) return;
        (entry as { origin: string }).origin = effective === "null" ? "opaque" : effective;
      })
      .catch(() => {});
  }

  holds(page: Page): boolean {
    return this.held.has(page);
  }

  private navigated(page: Page, url: string): void {
    const entry = this.held.get(page);
    if (!entry) return;
    entry.navigations++;
    const origin = tupleOrigin(url);
    if (!origin || entry.origin === "unknown") return;
    if (entry.origin === "opaque" || entry.origin !== origin) this.held.delete(page);
  }
}

/** The origin a URL says, when it says one for sure; undefined for a blank page, `data:` and the like. */
function tupleOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "blob:") return tupleOrigin(url.slice("blob:".length));
    if (parsed.protocol === "file:") return "file://";
    return ["http:", "https:", "ws:", "wss:", "ftp:"].includes(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Whether screenshots cover fields: on unless `--capture-cover off`, else `TURNO_BROWSER_CAPTURE_COVER=off`. */
export function captureCoverSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_CAPTURE_COVER ?? "").trim().toLowerCase();
  return !(value === "off" || value === "false" || value === "0");
}

/** The line turno-browser-mcp writes on stderr as it starts with `--capture-cover off`. */
export const COVER_OFF_LINE =
  "turno-browser-mcp: --capture-cover off: screenshots show password, one-time code, card, secret and vault fields as the page shows them";

/** Whether `--strict-captures` is on: the flag wins over `TURNO_BROWSER_STRICT_CAPTURES`; off when neither says. */
export function strictCapturesSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_STRICT_CAPTURES ?? "").trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}
