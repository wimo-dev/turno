import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { Browser, BrowserContext, ElementHandle, Frame, Locator, Page } from "patchright-core";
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
 * screenshot. A frame with more filled fields than `MAX_VALUES` has every one of them covered;
 * one with more than `MAX_BOXES` is covered whole, and so is the whole image when that frame is
 * the main one. A child frame of a page that rotates, scales or skews a frame is covered whole:
 * only a frame moved by a translation has its fields placed.
 *
 * With `--strict-captures on` (`TURNO_BROWSER_STRICT_CAPTURES`), a tab a secret went into
 * (`CaptureHolds`) takes no screenshot and makes no PDF until it shows another origin; a
 * recording's step shot asks the same (`captureRefusal`).
 *
 * The fields `browser_login` filled (`CaptureCover.kept`) are covered where the browser draws
 * them, wherever they sit, closed shadow roots included: the nodes their fills went into, and
 * what their selectors find now.
 *
 * Not covered: a value the page shows outside an input, a text area or a select (a paragraph, an
 * editable element, a canvas), a field that appears or moves between the read and the shot, a
 * PDF, a video, a trace, the screencast of the live view, and captures that do not go through
 * these two methods (`ElementHandle.screenshot` or a DevTools session in arbitrary code). A
 * recording's step shot, taken through the Chrome DevTools Protocol, goes through
 * `page.screenshot` when anything is to be covered (`capturesPlainly`).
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
  /**
   * The fields `browser_login` filled on `page` in its current hold: each is covered where the
   * browser draws it, wherever it sits (a closed shadow root included).
   */
  kept?(page: Page): readonly KeptField[];
}

/** A field `browser_login` filled: its selector, and the nodes its fill went into. */
export interface KeptField {
  locator: Locator;
  nodes: readonly ElementHandle[];
}

/**
 * Why a frame is covered whole: it could not be read in time (`frame`), it holds more than
 * `MAX_BOXES` filled fields, its page rotates, scales or skews a frame, or its place could not be
 * worked out.
 */
type FrameKind = "frame" | "frame-overflow" | "frame-transformed" | "frame-unplaced" | "frame-effect";

/**
 * One covered area, as the note names it: a field of a kind, a field whose value was not checked
 * (`MAX_VALUES`), a whole frame and why, or the whole image (the main frame holds more than
 * `MAX_BOXES` filled fields).
 */
export type CoveredKind = FieldKind | "hidden value" | "unchecked" | FrameKind | PageKind;

/**
 * Why the whole image is covered: the main frame holds more than `MAX_BOXES` filled fields, draws
 * a field to cover with an effect that can paint it outside its box, or is zoomed in (pinch zoom,
 * which the layout boxes do not show) while something is to be covered.
 */
type PageKind = "page-overflow" | "page-effect" | "page-zoomed";

/** Why a screenshot of a page whose main frame could not be read is refused. */
export const UNREAD_REFUSAL =
  "turno-browser takes no screenshot of this tab now: it could not read the page's fields within 2 s, so it cannot cover them. Try again once the page answers.";

/**
 * Why a screenshot is refused when a field `browser_login` filled could not be found in time, or
 * its nodes left the page and its selector finds none.
 */
export const KEPT_REFUSAL =
  "turno-browser takes no screenshot of this tab now: it could not find within 2 s where the fields browser_login filled are drawn, so it cannot cover them. Try again once the page answers, or navigate the tab to another page.";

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
  /** `e`: the field, or an element around it, is drawn with an effect that can paint it outside its box. */
  fields: { b: [number, number, number, number]; v?: string; t?: string; a?: string; n?: string; i?: string; e?: 1 }[];
  /** Each frame element's border box and its border and padding (left, top, right, bottom). */
  frames: { b: [number, number, number, number]; i: [number, number, number, number] }[];
  /** More filled fields than `MAX_VALUES`: the ones past it carry no value. */
  unchecked: boolean;
  /** More filled fields than `MAX_BOXES`. */
  overflow: boolean;
  /** A frame element of this document is rotated, scaled or skewed (not only translated). */
  bent: boolean;
  /** The visual viewport's scale (pinch zoom), or null when it cannot be read. */
  zoom: number | null;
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
    // A list (multiple, or a size over 1) shows its options, selected or not; a drop-down its choice.
    // An option shows its label, and its text when it has no label; both are read.
    if (el instanceof HTMLSelectElement)
      return Array.from(el.multiple || el.size > 1 ? el.options : el.selectedOptions)
        .map((o) => (o.label && o.label !== o.text ? `${o.label}\n${o.text}` : o.text))
        .join("\n");
    if (el instanceof HTMLInputElement) return silent.has(el.type.toLowerCase()) ? "" : el.value;
    return el instanceof HTMLTextAreaElement ? el.value : "";
  };
  // The element around `e` as it is drawn (the flat tree): its slot, its parent, or its shadow host.
  const up = (e: Element): Element | null => {
    if (e.assignedSlot) return e.assignedSlot;
    const root = e.getRootNode();
    return e.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  };
  // Whether one element moves its content other than by a translation.
  const moves = (s: CSSStyleDeclaration): boolean =>
    (s.transform !== "none" && !/^matrix\(1, 0, 0, 1, [^,]+, [^,]+\)$/.test(s.transform)) ||
    (s.rotate || "none") !== "none" ||
    (s.scale || "none") !== "none" ||
    (s.zoom || "1") !== "1" ||
    (s.offsetPath || "none") !== "none";
  // Whether an element and every element around it, through shadow hosts, at most translate it.
  const translated = (el: Element): boolean => {
    for (let e: Element | null = el; e; e = up(e)) if (moves(getComputedStyle(e))) return false;
    return true;
  };
  // Whether an element, or one around it, is drawn with an effect that can paint it elsewhere:
  // a reflection, a filter, a mask, or a move other than a translation. Known answers are kept.
  const drawn = new Map<Element, boolean>();
  const paints = (s: CSSStyleDeclaration): boolean =>
    moves(s) ||
    (s.filter || "none") !== "none" ||
    !["", "none"].includes(s.getPropertyValue("-webkit-box-reflect")) ||
    !["", "none"].includes(s.getPropertyValue("mask-image")) ||
    !["", "none"].includes(s.getPropertyValue("-webkit-mask-image")) ||
    !["", "none"].includes(s.getPropertyValue("-webkit-mask-box-image-source"));
  const elsewhere = (el: Element): boolean => {
    const chain: Element[] = [];
    let found = false;
    for (let e: Element | null = el; e; e = up(e)) {
      const known = drawn.get(e);
      if (known !== undefined) {
        found = known;
        break;
      }
      chain.push(e);
      if (paints(getComputedStyle(e))) {
        found = true;
        break;
      }
    }
    for (const e of chain) drawn.set(e, found);
    return found;
  };
  const frames: FrameRead["frames"] = [];
  let bent = false;
  const walk = (root: Document | ShadowRoot): void => {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (overflow) return;
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        if (!bent) bent = !translated(el);
        if (frames.length < maxBoxes) {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          const px = (name: string) => Number.parseFloat(s.getPropertyValue(name)) || 0;
          frames.push({
            b: [r.x, r.y, r.width, r.height],
            i: [
              px("border-left-width") + px("padding-left"),
              px("border-top-width") + px("padding-top"),
              px("border-right-width") + px("padding-right"),
              px("border-bottom-width") + px("padding-bottom"),
            ],
          });
        }
        continue;
      }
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
      // A text shadow is the field's own; the rest may come from an element around it.
      const e = (getComputedStyle(el).textShadow || "none") !== "none" || elsewhere(el) ? { e: 1 as const } : {};
      if (filled > maxValues) {
        fields.push({ b, ...e });
        continue;
      }
      const input = el as HTMLInputElement;
      fields.push({
        ...e,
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
    frames,
    unchecked: filled > maxValues,
    overflow,
    bent,
    zoom: typeof visualViewport?.scale === "number" ? visualViewport.scale : null,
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
  return luhn(value.replace(/[ -]/g, ""));
}

/**
 * Whether `text` holds a card number among other words: a run of digit groups (spaces or dashes
 * between) of which some consecutive groups make 13 to 19 digits that pass Luhn.
 */
export function cardIn(text: string): boolean {
  for (const run of text.matchAll(/(?<!\d)\d+(?:[ -]+\d+)*(?!\d)/g)) {
    const groups = run[0].split(/[ -]+/);
    for (let i = 0; i < groups.length; i++) {
      let digits = "";
      for (let j = i; j < groups.length; j++) {
        digits += groups[j];
        if (digits.length > 19) break;
        if (luhn(digits)) return true;
      }
    }
  }
  return false;
}

function luhn(digits: string): boolean {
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
  if (cardIn(field.v)) return "card";
  // A list select's options come one per line.
  return hides(field.v) || field.v.split("\n").some((line) => hides(line)) ? "hidden value" : undefined;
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

/**
 * What to cover in a page now, in CSS pixels of its main frame's viewport, and the main frame's
 * geometry; `whole` when the image is covered whole.
 */
interface Plan {
  covers: { box: Box; kind: CoveredKind }[];
  main: FrameRead;
  whole?: PageKind;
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

type Rect = { x: number; y: number; width: number; height: number };

/**
 * Where a frame's viewport starts in the main one, the part of it that shows, and how far the
 * boxes the browser gives for elements in it may sit up and left of where they are (`errs`, one
 * of them): Playwright places a frame of another process from its element's border corner.
 */
interface FrameMap {
  x: number;
  y: number;
  clip?: Box;
  errs: [number, number][];
}

/** A frame that cannot be placed, and the frame around it (or itself) to cover whole for it. */
interface Lost {
  lost: Frame;
  kind: FrameKind;
}

/**
 * Reads every frame of `page` and works out what to cover. Throws `UNREAD_REFUSAL` when the main
 * frame cannot be read, or a child frame to cover whole has no known box, and `KEPT_REFUSAL` when
 * a field `browser_login` filled (`CaptureCover.kept`) cannot be read in time, or none of its
 * nodes is in the page and its selector finds nothing.
 */
async function planOf(page: Page, cover: CaptureCover): Promise<Plan> {
  const deadline = Date.now() + READ_MS;
  const main = page.mainFrame();
  const frames = page.frames();
  const read = (frame: Frame) => frame.evaluate(readFields, [MAX_VALUES, MAX_BOXES] as [number, number]);
  const reads = new Map<Frame, Outcome<FrameRead>>();
  await Promise.all(
    frames.map(async (frame) => {
      reads.set(frame, await by(read(frame), deadline));
    }),
  );
  const mainRead = reads.get(main);
  if (!mainRead?.ok) throw new Error(UNREAD_REFUSAL);
  // More filled fields than are read: nothing in the image is placed, so all of it is covered.
  if (mainRead.value.overflow) return { covers: [], main: mainRead.value, whole: "page-overflow" };
  const fieldsOf = (got: Outcome<FrameRead> | undefined) =>
    got?.ok && !got.value.overflow
      ? got.value.fields.flatMap((field) => {
          // Over `MAX_VALUES` filled fields: every one of them is covered, checked or not.
          const kind = got.value.unchecked ? "unchecked" : kindOf(field, (v) => cover.hides(v));
          return kind ? [{ b: box4(field.b), kind, effect: field.e === 1 }] : [];
        })
      : undefined;
  const mainFields = fieldsOf(mainRead) ?? [];
  if (mainFields.some((f) => f.effect)) return { covers: [], main: mainRead.value, whole: "page-effect" };
  // Boxes the browser gives (not the page's scripts), read once and only for a frame with
  // something to cover or such a frame inside it: its root element's, and its frame element's.
  const once = <T>(get: (frame: Frame) => Promise<T>) => {
    const known = new Map<Frame, Promise<Outcome<T>>>();
    return (frame: Frame) => {
      const seen = known.get(frame);
      if (seen) return seen;
      const got = by(get(frame), Date.now() + READ_MS);
      known.set(frame, got);
      return got;
    };
  };
  const rootOf = once((frame) => frame.locator("css=:root").boundingBox({ timeout: READ_MS }));
  const elementOf = once(async (frame): Promise<Rect | null> => {
    const handle = await frame.frameElement();
    try {
      return await handle.boundingBox();
    } finally {
      await handle.dispose().catch(() => {});
    }
  });
  const near = (a: number, b: number) => Math.abs(a - b) < 1.5;
  // Each parent's frame elements by the whole pixel of their corner, read once; elements alike
  // in place, size and border count once (whatever their number, they agree on where a frame is).
  const indexes = new Map<Frame, Map<string, FrameRead["frames"]>>();
  const indexOf = (parent: Frame, got: FrameRead) => {
    let index = indexes.get(parent);
    if (index) return index;
    index = new Map();
    const seen = new Set<string>();
    for (const element of got.frames) {
      const { b, i } = element;
      const alike = [...b, ...i].map((v) => Math.round(v * 2)).join(",");
      if (seen.has(alike)) continue;
      seen.add(alike);
      const key = `${Math.floor(b[0])},${Math.floor(b[1])}`;
      const bucket = index.get(key);
      if (bucket) bucket.push({ b, i });
      else index.set(key, [{ b, i }]);
    }
    indexes.set(parent, index);
    return index;
  };
  // Each frame's place, or why it has none, worked out once (a failure included).
  const maps = new Map<Frame, FrameMap | Lost | "none">([[main, { x: 0, y: 0, errs: [[0, 0]] }]]);
  const place = async (frame: Frame): Promise<FrameMap | Lost | "none"> => {
    const parent = frame.parentFrame();
    if (!parent) return "none";
    const parentMap = await mapOf(parent);
    if (parentMap === "none" || "lost" in parentMap) return parentMap;
    const lost = (kind: FrameKind): Lost => ({ lost: frame, kind });
    const parentRead = reads.get(parent);
    if (!parentRead?.ok) return lost("frame");
    if (parentRead.value.bent) return lost("frame-transformed");
    const got = reads.get(frame);
    if (!got?.ok) return lost("frame");
    const [root, element] = await Promise.all([rootOf(frame), elementOf(frame)]);
    if (!root.ok || !element.ok) return lost("frame");
    // No box: the frame is not rendered (a hidden frame element).
    if (!root.value || !element.value) return "none";
    const [, , rw, rh] = got.value.root;
    const [vw, vh] = got.value.view;
    if (rw <= 0 || rh <= 0) return lost("frame-unplaced");
    // The root's box as the browser draws it against the one the frame reads: a frame in the same
    // process that is scaled shows it here.
    if (!near(root.value.width, rw) || !near(root.value.height, rh)) return lost("frame-transformed");
    // The frame element, in the parent's own read, whose content box has the frame's viewport
    // size on both axes and sits where the browser gives the element's box.
    const e = element.value;
    const index = indexOf(parent, parentRead.value);
    const places: { x: number; y: number; err: [number, number] }[] = [];
    for (const [ex, ey] of parentMap.errs) {
      // The element's corner in the parent's own read, where the browser's box says it is.
      const cx = e.x + ex - parentMap.x;
      const cy = e.y + ey - parentMap.y;
      for (let gx = Math.floor(cx) - 2; gx <= Math.floor(cx) + 2; gx++)
        for (let gy = Math.floor(cy) - 2; gy <= Math.floor(cy) + 2; gy++)
          for (const { b, i } of index.get(`${gx},${gy}`) ?? []) {
            if (!near(b[0], cx) || !near(b[1], cy) || !near(b[2], e.width) || !near(b[3], e.height)) continue;
            if (!near(b[2] - i[0] - i[2], vw) || !near(b[3] - i[1] - i[3], vh)) continue;
            places.push({ x: parentMap.x + b[0] + i[0], y: parentMap.y + b[1] + i[1], err: [ex, ey] });
          }
    }
    const first = places[0];
    if (!first || places.some((p) => !near(p.x, first.x) || !near(p.y, first.y))) return lost("frame-unplaced");
    const clip = intersect({ x: first.x, y: first.y, w: vw, h: vh }, parentMap.clip);
    if (!clip) return "none";
    // In this frame the browser's boxes are off as its parent's are, or, when it runs in a
    // process of its own, by its element's border and padding more.
    const own: [number, number] = [first.x - e.x, first.y - e.y];
    const errs = uniq([...places.map((p) => p.err), own]);
    return { x: first.x, y: first.y, clip, errs };
  };
  const mapOf = async (frame: Frame): Promise<FrameMap | Lost | "none"> => {
    const known = maps.get(frame);
    if (known !== undefined) return known;
    const got = await place(frame);
    maps.set(frame, got);
    return got;
  };
  // A box the browser gives for an element of a frame placed at `map`, from each place it may be
  // (`FrameMap.errs`), cut to the part of the frame that shows.
  const spread = (r: Rect, map: FrameMap | undefined): Box | undefined => {
    const errs = map?.errs ?? [[0, 0]];
    const x0 = Math.min(...errs.map(([ex]) => r.x + ex));
    const y0 = Math.min(...errs.map(([, ey]) => r.y + ey));
    const x1 = Math.max(...errs.map(([ex]) => r.x + ex + r.width));
    const y1 = Math.max(...errs.map(([, ey]) => r.y + ey + r.height));
    return intersect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, map?.clip);
  };
  // The fields browser_login filled, as the browser draws them (the read above does not reach a
  // closed shadow root). A node a fill went into is judged by itself: gone with its frame,
  // removed from the page, or in it (drawn or not). What the field's selector finds now is
  // covered too. A field whose nodes are all gone with their frame shows nothing; one with no
  // node in the page and nothing its selector finds is refused, as turno does not know where its
  // value is drawn.
  type Drawn = { frame: Frame; rect: Rect | null };
  const nodeOf = async (node: ElementHandle): Promise<"gone" | "removed" | Drawn> => {
    const frame = await node.ownerFrame().catch(() => null);
    if (!frame || frame.isDetached()) return "gone";
    try {
      if (!(await node.evaluate((n) => n.isConnected))) return "removed";
      return { frame, rect: await node.boundingBox() };
    } catch (error) {
      if (frame.isDetached()) return "gone";
      throw error;
    }
  };
  const foundBy = async (locator: Locator): Promise<Drawn[]> => {
    // Disposed of once read, a late answer included (`by` no longer waits for it then).
    const handles = await locator.elementHandles();
    try {
      const drawn = await Promise.all(
        handles.map(async (handle) => ({ frame: await handle.ownerFrame(), rect: await handle.boundingBox() })),
      );
      return drawn.flatMap(({ frame, rect }) => (frame ? [{ frame, rect }] : []));
    } finally {
      await Promise.all(handles.map((handle) => handle.dispose().catch(() => {})));
    }
  };
  const keptOf = async (field: KeptField): Promise<Drawn[]> => {
    const states = await Promise.all(field.nodes.map(nodeOf));
    if (states.length && states.every((state) => state === "gone")) return [];
    const inPage = states.filter((state): state is Drawn => typeof state === "object");
    const now = await foundBy(field.locator);
    if (!inPage.length && !now.length) throw new Error(KEPT_REFUSAL);
    return [...inPage, ...now];
  };
  const keptDeadline = Date.now() + READ_MS;
  const keptReads = await Promise.all((cover.kept?.(page) ?? []).map((field) => by(keptOf(field), keptDeadline)));
  if (keptReads.some((got) => !got.ok)) throw new Error(KEPT_REFUSAL);
  const covers: Plan["covers"] = [];
  // The frames to cover whole, each the outermost one for its reason.
  const wholeFrames = new Map<Frame, FrameKind>();
  for (const frame of frames) {
    if (frame === main || frame.isDetached()) continue;
    const got = reads.get(frame);
    const fields = fieldsOf(got);
    if (fields && !fields.length) continue;
    const map = await mapOf(frame);
    if (map === "none") continue;
    if ("lost" in map) {
      if (!wholeFrames.has(map.lost)) wholeFrames.set(map.lost, map.kind);
      continue;
    }
    if (!fields) {
      wholeFrames.set(frame, got?.ok ? "frame-overflow" : "frame");
      continue;
    }
    if (fields.some((f) => f.effect)) {
      wholeFrames.set(frame, "frame-effect");
      continue;
    }
    for (const { b, kind } of fields) {
      const box = intersect({ x: map.x + b.x, y: map.y + b.y, w: b.w, h: b.h }, map.clip);
      if (box) covers.push({ box, kind });
    }
  }
  for (const { b, kind } of mainFields) covers.push({ box: b, kind });
  // Each node of a field browser_login filled that is drawn: placed as its frame is, or its frame
  // covered whole when it has no place. A node with no box is not rendered and shows nothing.
  const keptBoxes: { frame: Frame; box: Box }[] = [];
  for (const got of keptReads) {
    if (!got.ok) continue;
    for (const { frame, rect } of got.value) {
      if (!frame || !rect || frame.isDetached()) continue;
      const map = await mapOf(frame);
      if (map === "none") continue;
      if ("lost" in map) {
        if (!wholeFrames.has(map.lost)) wholeFrames.set(map.lost, map.kind);
        continue;
      }
      const box = spread(rect, map);
      if (box) keptBoxes.push({ frame, box });
    }
  }
  // A frame inside one covered whole needs no cover of its own; known answers are kept.
  const inside = new Map<Frame, boolean>();
  const insideWhole = (frame: Frame): boolean => {
    const known = inside.get(frame);
    if (known !== undefined) return known;
    const parent = frame.parentFrame();
    const got = parent ? wholeFrames.has(parent) || insideWhole(parent) : false;
    inside.set(frame, got);
    return got;
  };
  // A filled field already covered (its box inside a cover, or its frame covered whole) counts once.
  const holds = (a: Box, b: Box) =>
    a.x <= b.x + 1.5 && a.y <= b.y + 1.5 && a.x + a.w >= b.x + b.w - 1.5 && a.y + a.h >= b.y + b.h - 1.5;
  for (const { frame, box } of keptBoxes) {
    if (wholeFrames.has(frame) || insideWhole(frame) || covers.some((c) => holds(c.box, box))) continue;
    covers.push({ box, kind: "hidden value" });
  }
  // A frame covered whole: its element's box, as the browser gives it, from each place it may be.
  for (const [frame, kind] of wholeFrames) {
    if (insideWhole(frame)) continue;
    const el = await elementOf(frame);
    if (!el.ok) {
      if (frame.isDetached()) continue;
      throw new Error(UNREAD_REFUSAL);
    }
    // No box: the frame element is not rendered.
    if (!el.value) continue;
    const parent = frame.parentFrame();
    const parentMap = parent ? maps.get(parent) : undefined;
    const placed = parentMap && parentMap !== "none" && !("lost" in parentMap) ? parentMap : undefined;
    const box = spread(el.value, placed);
    if (box) covers.push({ box, kind });
  }
  // Zoomed in (pinch zoom): the boxes read are not where the image shows them.
  const zoom = mainRead.value.zoom;
  if (covers.length && (zoom === null || Math.abs(zoom - 1) > 0.005))
    return { covers: [], main: mainRead.value, whole: "page-zoomed" };
  return { covers, main: mainRead.value };
}

/** Pairs without repeats (within half a pixel). */
function uniq(pairs: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pairs) if (!out.some((o) => Math.abs(o[0] - p[0]) < 0.5 && Math.abs(o[1] - p[1]) < 0.5)) out.push(p);
  return out;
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

/** Painting work allowed, in times the image's pixels, before the boxes' bounds are painted instead. */
const PAINT_LIMIT = 4;

/**
 * The image with `boxes` (image pixels) painted over, and its size. When the boxes add up to more
 * than `PAINT_LIMIT` times the image, the one box around them all is painted instead.
 */
export function painted(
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
  // A pixel more on each side: a field's edge falls between pixels.
  let rects = boxes.flatMap((b) => {
    const x0 = Math.max(0, Math.floor(b.x) - 1);
    const y0 = Math.max(0, Math.floor(b.y) - 1);
    const x1 = Math.min(width, Math.ceil(b.x + b.w) + 1);
    const y1 = Math.min(height, Math.ceil(b.y + b.h) + 1);
    return x1 > x0 && y1 > y0 ? [[x0, y0, x1, y1] as const] : [];
  });
  const work = rects.reduce((sum, [x0, y0, x1, y1]) => sum + (x1 - x0) * (y1 - y0), 0);
  if (work > PAINT_LIMIT * width * height)
    rects = [
      rects.reduce(
        (a, r) => [Math.min(a[0], r[0]), Math.min(a[1], r[1]), Math.max(a[2], r[2]), Math.max(a[3], r[3])] as const,
      ),
    ];
  for (const [x0, y0, x1, y1] of rects) {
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
  const inImage = plan.whole ? [{ box: area, kind: plan.whole }] : plan.covers.filter((c) => intersect(c.box, area));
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
    const plan = await planOf(page, cover);
    return !plan.whole && plan.covers.length === 0;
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

type FieldWordKind = Exclude<CoveredKind, FrameKind | PageKind>;

const EFFECTS = "a reflection, a filter, a mask, a shadow or a transform";

/** The words for each kind of field, in the order a line lists them. */
const KIND_WORDS: Record<FieldWordKind, string> = {
  password: "a password",
  "one-time code": "a one-time code",
  card: "a card number",
  secret: "a secret",
  "hidden value": "a value turno hides from results",
  unchecked: `a value turno did not check (the frame has over ${MAX_VALUES} filled fields)`,
};
const ORDER = Object.keys(KIND_WORDS) as FieldWordKind[];

/** Why frames are covered whole, for one frame and for several. */
const FRAME_WORDS: Record<FrameKind, [string, string]> = {
  frame: [
    `turno could not read the fields in it within ${READ_MS / 1000} s`,
    `turno could not read the fields in them within ${READ_MS / 1000} s`,
  ],
  "frame-overflow": [
    `it holds over ${MAX_BOXES} filled fields, more than turno reads`,
    `they hold over ${MAX_BOXES} filled fields each, more than turno reads`,
  ],
  "frame-transformed": [
    "the page rotates, scales or skews a frame, so turno cannot place the fields in it",
    "the page rotates, scales or skews a frame, so turno cannot place the fields in them",
  ],
  "frame-unplaced": [
    "turno could not work out where it sits on the page",
    "turno could not work out where they sit on the page",
  ],
  "frame-effect": [
    `it draws a field to cover with an effect turno cannot place (${EFFECTS})`,
    `they draw a field to cover with an effect turno cannot place (${EFFECTS})`,
  ],
};

/** The line a result with a covered image carries. */
export function coveredLine(kinds: readonly CoveredKind[]): string {
  if (kinds.includes("page-overflow"))
    return `The image is covered whole: the page holds over ${MAX_BOXES} filled fields, more than turno reads before a screenshot.`;
  if (kinds.includes("page-zoomed"))
    return "The image is covered whole: the page is zoomed in, so turno cannot place the fields to cover.";
  if (kinds.includes("page-effect"))
    return `The image is covered whole: the page draws a field to cover with an effect turno cannot place (${EFFECTS}).`;
  const fields = kinds.filter((k): k is FieldWordKind => k in KIND_WORDS);
  const sentences: string[] = [];
  if (fields.length) {
    const words = ORDER.filter((k) => fields.includes(k)).map((k) => KIND_WORDS[k]);
    const list = words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0];
    const n = fields.length;
    sentences.push(
      `The image covers ${n} field${n === 1 ? "" : "s"} that ${n === 1 ? "holds" : "hold"} ${list}, so ${n === 1 ? "its value does" : "their values do"} not show.`,
    );
  }
  for (const kind of Object.keys(FRAME_WORDS) as FrameKind[]) {
    const n = kinds.filter((k) => k === kind).length;
    if (!n) continue;
    const lead = sentences.length ? "It also covers" : "The image covers";
    sentences.push(`${lead} ${n === 1 ? "a frame" : `${n} frames`} whole: ${FRAME_WORDS[kind][n === 1 ? 0 : 1]}.`);
  }
  return sentences.join(" ");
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
