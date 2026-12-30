/**
 * The PerimeterX/HUMAN press-and-hold, answered with this browser's own pointer.
 *
 * The page shows `#px-captcha` with a button inside it; the person presses and holds until the
 * button's own state says the check is done. SeleniumBase holds the button and reads its progress
 * (`element.py` L532-L583); no source says how long the hold lasts or how progress shows, so the
 * hold here is a native hold plan (micro-moves at a human rate), ended by the first of: the widget
 * leaving the page, a state the page puts on the button, or the cap. The type is experimental and
 * off until the person turns `captchaLocal.perimeterx` on.
 */

import type { Page } from "patchright-core";
import type { HumanInput } from "./human-input.js";
import { personaFor } from "./humanize.js";
import { hold as planHold } from "./native-core.js";

/**
 * How the button shows the hold's progress, as the page renders it: the ARIA value it keeps, or a
 * style it rewrites. `done` says the state means the check passed.
 */
export interface PerimeterxState {
  value: number;
  done: boolean;
}

/** The widget's button, in page coordinates, and whatever state the page shows on it. */
export interface PerimeterxButton {
  box: { x: number; y: number; width: number; height: number };
  state?: PerimeterxState;
}

/** Reads `#px-captcha` and the button inside it; undefined when the page shows neither. */
export async function readPerimeterxButton(page: Page): Promise<PerimeterxButton | undefined> {
  const box = await page
    .evaluate(() => {
      const widget = document.getElementById("px-captcha");
      if (!widget) return undefined;
      const button = widget.querySelector<HTMLElement>("button, [role='button'], div") ?? widget;
      const rect = button.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    })
    .catch(() => undefined);
  if (!box || box.width <= 0 || box.height <= 0) return undefined;
  // Spelled out: a spread of the state would read it as fields of its own.
  const state = await perimeterxState(page);
  return { box, state: { value: state.value, done: state.done } };
}

/** The state the page shows on the widget's button, when it shows one. */
export async function perimeterxState(page: Page): Promise<PerimeterxState> {
  const state = await page
    .evaluate(() => {
      const widget = document.getElementById("px-captcha");
      if (!widget) return undefined;
      const button = widget.querySelector<HTMLElement>("button, [role='button'], div") ?? widget;
      const pressed = widget.getAttribute("aria-valuenow") ?? button.getAttribute("aria-valuenow");
      const value = pressed === null ? Number.NaN : Number(pressed);
      const text = `${widget.getAttribute("class") ?? ""} ${button.getAttribute("class") ?? ""}`;
      const classes = text.split(" ");
      const done = ["px-captcha-ok", "px-captcha-done", "px-captcha-hidden"].some((name) => classes.includes(name));
      return { value, done };
    })
    .catch(() => undefined);
  return { value: state && Number.isFinite(state.value) ? state.value : 0, done: state?.done ?? false };
}

export type PerimeterxOutcome =
  | { state: "passed" }
  | { state: "failed" }
  /** The hold ended with the widget still there and no state saying it passed. */
  | { state: "asked-again" };

/** The share of the ring (0 to 100) that the hold waits for before it lets go, 150 to 250 ms later. */
export const PERIMETERX_DONE = 90;

/**
 * How much longer to hold by: the time the page still needs to show {@link PERIMETERX_DONE} at the
 * rate it has shown so far, and 150 to 250 ms more once it has. A page that shows no progress at
 * all gets a full second between reads. The cap of the whole hold stays with the caller.
 */
export function perimeterxHoldMs(progress: number, elapsedMs = 0, done = PERIMETERX_DONE): number {
  if (progress <= 0 || elapsedMs <= 0) return 1_000;
  const shown = Math.min(progress, 100);
  if (shown >= done) return 150 + Math.round((shown / 100) * 100);
  const perMs = shown / elapsedMs;
  return Math.max(1_000, Math.ceil((done - shown) / perMs));
}

export interface PerimeterxOptions {
  page: Page;
  /** The identity's human input, which keeps where its own pointer last was. */
  input: HumanInput;
  /** Where the button is, when the caller already read it. */
  button?: PerimeterxButton;
  /** The cap on one hold, from the plan (15 s). */
  capMs?: number;
  /** How long the widget may take to go once the hold ends. */
  timeoutMs?: number;
  /** The seed of the hold plan, so a run repeats exactly. */
  seed?: number;
}

/**
 * Presses and holds the widget's button until the page says the check is done, then releases 150
 * to 250 ms later. Each stretch of the hold reads the page's state again and plays the next native
 * hold plan from there, so the progress reader sees the widget change while the button stays down.
 */
export async function solvePerimeterx(options: PerimeterxOptions): Promise<PerimeterxOutcome> {
  const { page } = options;
  const button = options.button ?? (await readPerimeterxButton(page));
  if (!button) return { state: "asked-again" };
  const seed = options.seed ?? 13;
  const capMs = options.capMs ?? 15_000;
  const started = Date.now();
  let held = 0;
  let pointer: { x: number; y: number } | undefined;
  let down = false;
  try {
    while (Date.now() - started < capMs) {
      const state = await perimeterxState(page);
      if (state.done) break;
      const stretch = Math.min(perimeterxHoldMs(state.value, held), capMs - held);
      if (stretch <= 0) break;
      const plan = planHold(button.box, stretch, seed + held, personaFor(seed + held));
      for (const row of plan.rows) {
        await page.mouse.move(row[0], row[1]);
        pointer = { x: row[0], y: row[1] };
        if (!down) {
          await page.mouse.down();
          down = true;
          options.input.remember(page, pointer);
        }
        if (row[2] > 0) await new Promise<void>((resolve) => setTimeout(resolve, row[2]));
        if (Date.now() - started >= capMs) break;
      }
      if (down) await page.mouse.up();
      down = false;
      held = Date.now() - started;
    }
    if (down) await page.mouse.up();
    down = false;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const waiting = Date.now();
    while (Date.now() - waiting < timeoutMs) {
      if ((await readPerimeterxButton(page)) === undefined) return { state: "passed" };
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return (await perimeterxState(page)).done ? { state: "passed" } : { state: "asked-again" };
  } finally {
    if (down) await page.mouse.up().catch(() => undefined);
  }
}
