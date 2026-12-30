/**
 * The DataDome slider, answered with this browser's own pointer.
 *
 * The slide lives inside a cross-origin frame: `div.slider` on the left and `div.sliderTarget`
 * somewhere to its right in the same frame. The drag is the one SeleniumBase measured (its
 * `sb_cdp.py` L2623-L2651): the slider's centre to the target's centre, 22.5 px further right and
 * 3 px lower, played with the native drag plan. SeleniumBase opens the frame's address in a second
 * tab because its screen helpers cannot see into a frame; this browser can, so the page keeps the
 * tab the person asked for.
 *
 * The success is the frame leaving after the drag; DataDome's own `set-cookie` is logged by the
 * reputation log, not parsed here. Every drag is a `captchaLocal.datadome` action, off until the
 * person turns it on, and logged before it happens (the caller writes that line).
 */

import type { Page } from "patchright-core";
import type { HumanInput } from "./human-input.js";
import { personaFor } from "./humanize.js";
import { drag as planDrag } from "./native-core.js";

/** Where the slide starts, and where its target sits, in the frame's own CSS pixels. */
export interface DatadomeSlide {
  from: { x: number; y: number };
  to: { x: number; y: number };
}

/** The pixel offsets SeleniumBase drops the slider by: 22.5 px right of the target, 3 px down. */
export const DATADOME_DROP_X = 22.5;
export const DATADOME_DROP_Y = 3;

export type DatadomeOutcome = { state: "passed" } | { state: "failed" } | { state: "unchanged" };

/**
 * Reads the slider and its target inside the page's DataDome frame, in page coordinates. The frame
 * is the one the challenge is served from; the slider is `div.slider` and the target
 * `div.sliderTarget`, as SeleniumBase finds them.
 */
export async function readDatadomeSlide(page: Page): Promise<DatadomeSlide | undefined> {
  const slide = { from: { x: 0, y: 0 }, to: { x: 0, y: 0 } };
  const found = await page
    .evaluate((out: typeof slide) => {
      const frame = document.querySelector<HTMLIFrameElement>("iframe[src*='captcha-delivery.com']");
      if (!frame) return false;
      const rect = frame.getBoundingClientRect();
      const slider = frame.contentDocument?.querySelector<HTMLElement>("div.slider");
      const target = frame.contentDocument?.querySelector<HTMLElement>("div.sliderTarget");
      if (!slider || !target) return false;
      const a = slider.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      out.from = { x: rect.left + a.left + a.width / 2, y: rect.top + a.top + a.height / 2 };
      out.to = { x: rect.left + b.left + b.width / 2, y: rect.top + b.top + b.height / 2 };
      return true;
    }, slide)
    .catch(() => false);
  return found ? slide : undefined;
}

/** Whether the page still shows the DataDome frame. */
export async function datadomeShowing(page: Page): Promise<boolean> {
  return await page
    .evaluate(() => document.querySelector("iframe[src*='captcha-delivery.com']") !== null)
    .catch(() => false);
}

export interface DatadomeOptions {
  page: Page;
  /** The identity's human input, which keeps where its own pointer last was. */
  input: HumanInput;
  /** Where the slider and its target are, when the caller already read them. */
  slide?: DatadomeSlide;
  /** How long the frame may take to go once the drag ends. */
  timeoutMs?: number;
  /** The seed of the plan, so a run repeats exactly; a caller with a persona passes its own. */
  seed?: number;
}

/**
 * Drags the DataDome slider onto its target and waits for the frame to go. Nothing is sent outside
 * this browser, and nothing is logged here: the caller writes the reputation line before calling.
 */
export async function solveDatadome(options: DatadomeOptions): Promise<DatadomeOutcome> {
  try {
    return await solveDatadomeUnsafe(options);
  } catch (error) {
    throw new Error(`Datadome: ${String(error)}`);
  }
}

async function solveDatadomeUnsafe(options: DatadomeOptions): Promise<DatadomeOutcome> {
  const { page } = options;
  const slide = options.slide ?? (await readDatadomeSlide(page));
  if (!slide) return { state: "unchanged" };
  const seed = options.seed ?? 11;
  const from = slide.from;
  const to = { x: slide.to.x + DATADOME_DROP_X, y: slide.to.y + DATADOME_DROP_Y };
  const plan = planDrag(
    from,
    to,
    { overshoot: 4 },
    {
      seed,
      persona: personaFor(seed),
      level: "full",
    },
  );
  await page.mouse.move(from.x, from.y);
  options.input.remember(page, from);
  await page.mouse.down();
  // The plan's last row carries no button: the pointer is lifted there, and once.
  for (const row of plan.rows) {
    await page.mouse.move(row[0], row[1]);
    if (row[2] > 0) await new Promise<void>((resolve) => setTimeout(resolve, row[2]));
  }
  await page.mouse.up();
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 15_000;
  while (Date.now() - started < timeoutMs) {
    if (!(await datadomeShowing(page))) return { state: "passed" };
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  return { state: "failed" };
}

/**
 * DataDome's device check, the interstitial with no slide: nothing to drag and nothing to type. The
 * wait ends when the check's frame or page leaves; a blank page that lasts, or the page closing, is
 * a hang. Like the slider, nothing here is clicked.
 */
export type DatadomeCheck = { state: "checked" } | { state: "waiting" } | { state: "hang"; why: string };

/** Whether the page shows DataDome's device check rather than the slider. */
export async function datadomeCheckShowing(page: Page): Promise<boolean> {
  return await page
    .evaluate(() =>
      Boolean(
        document.querySelector(
          "iframe[src*='captcha-delivery.com/interstitial/'], iframe[src*='geo.captcha-delivery.com/interstitial/']",
        ),
      ),
    )
    .catch(() => false);
}

export async function waitDatadomeCheck(
  page: Page,
  { timeoutMs = 60_000, pollMs = 500 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<DatadomeCheck> {
  const started = Date.now();
  let blankSince: number | undefined;
  while (Date.now() - started < timeoutMs) {
    if (page.isClosed()) return { state: "hang", why: "the page closed while the check was waiting" };
    if (!(await datadomeCheckShowing(page))) return { state: "checked" };
    const url = page.url();
    const blank = url === "about:blank" || url === "";
    blankSince = blank ? (blankSince ?? Date.now()) : undefined;
    if (blankSince !== undefined && Date.now() - blankSince >= 10_000)
      return { state: "hang", why: "the check left a blank page for more than ten seconds" };
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  return { state: "waiting" };
}
