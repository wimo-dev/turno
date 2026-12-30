/**
 * The reCAPTCHA v2 image grid: watch the widget, read the tiles, decide, click, verify.
 *
 * The widget's own traffic names each round: `/recaptcha/api2/reload` carries the prompt and the
 * images it asks about, `userverify` the verdict, and `payload` the position of one tile that
 * changed. Everything the loop needs is read from those bodies (Captain reads them the same way),
 * so the grid is not re-scraped from the DOM for its own cases.
 *
 * The decision is the caller's: local tiles from `turno-vision` when the person installed a model,
 * the hosted model when they configured one. This module never guesses: a tile the policy puts in
 * the band is re-read (test-time augmentation), and a round that stays in the band reloads, because
 * a fresh challenge beats a guess. Every round and reload is a reputation line the caller writes
 * before it happens.
 */

import type { Page } from "patchright-core";
import type { HumanInput } from "./human-input.js";

/** What one round of the grid asks: the prompt, its kind, and the grid's shape. */
export interface GridRound {
  rows: number;
  cols: number;
  /** The category asked, as the widget words it ("cars", "crosswalks"). */
  prompt: string;
  /** `image` for a tile grid, `dynamic` for the 3 by 3 whose cells change, `multi` for 4 by 4 sequences. */
  type: string;
  /** The images of the round, as the bodies the widget downloaded, in tile order. */
  tiles: readonly Uint8Array[];
}

/** What one verify answered. */
export type GridVerdict = "passed" | "retry" | "next" | "unknown";

/** The most rounds one challenge may take, and reloads one round may ask for. */
export const MAX_ROUNDS = 5;
export const MAX_RELOADS = 3;

const GRID_TRAFFIC = [
  "/recaptcha/api2/reload",
  "/recaptcha/enterprise/reload",
  "/recaptcha/api2/userverify",
  "/recaptcha/enterprise/userverify",
  "/recaptcha/api2/payload",
  "/recaptcha/enterprise/payload",
];

/** Whether a request URL is the grid's own traffic. */
export function isGridTraffic(url: string): boolean {
  return GRID_TRAFFIC.some((part) => url.includes(part));
}

/** The leading `)]}'` XSSI prefix Google wraps its answers in, dropped. */
export function stripXssi(text: string): string {
  const at = text.indexOf("\n");
  return text.startsWith(")]}'") && at >= 0 ? text.slice(at + 1) : text;
}

/**
 * Reads a `reload` answer: the first line names the round's shape and prompt, and the image URLs
 * follow in the body. `rows` and `cols` are only in the line when the widget says them.
 */
export function readGridRound(text: string): { shape: string; prompt: string; images: readonly string[] } | undefined {
  const body = stripXssi(text);
  const line = body.split("\n")[0] ?? "";
  if (!line.startsWith("[")) return undefined;
  // The line is JSON with a shape, a length and a prompt; the rest of the body names the images.
  let head: unknown;
  try {
    head = JSON.parse(line.endsWith(",") ? line.slice(0, -1) : line);
  } catch {
    return undefined;
  }
  if (!Array.isArray(head)) return undefined;
  const prompt = typeof head[2] === "string" ? head[2] : typeof head[1] === "string" ? head[1] : "";
  const shape = typeof head[0] === "string" ? head[0] : "";
  // Google escapes the slash inside JSON strings, so both spellings name an image.
  const images = [...body.matchAll(/https:(?:\\\/\\\/|\/\/)[^"\s]+/g)].map((m) =>
    m[0]!.replace(/\\u003d/g, "=").replace(/\\u0026/g, "&"),
  );
  return { shape, prompt, images };
}

/** The verdict a `userverify` answer carries: `1` passed, `false` retry, `rresp` next round. */
export function readGridVerdict(text: string): GridVerdict {
  const body = stripXssi(text).trim();
  if (body.startsWith("true") || /^\[?true[\],]/.test(body)) return "passed";
  if (body.startsWith("false") || /^\[?false[\],]/.test(body)) return "retry";
  if (body.includes('"rresp"') || body.includes("uvresp")) return "next";
  return "unknown";
}

/** The grid's frame, when the page shows one: `bframe` holds the challenge. */
export async function gridFrame(page: Page): Promise<boolean> {
  return await page
    .evaluate(() =>
      Boolean(
        document.querySelector('iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]'),
      ),
    )
    .catch(() => false);
}

/**
 * Waits until every tile shows: `img.complete` with a size, or the cell's overlay gone. The grid
 * polls every 150 ms up to `timeoutMs`, as the plan asks.
 */
export async function gridReady(page: Page, timeoutMs = 4_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const ready = await page
      .evaluate(() => {
        const frame = document.querySelector<HTMLIFrameElement>(
          'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]',
        );
        const doc = frame?.contentDocument;
        const tiles = doc?.querySelectorAll<HTMLImageElement>(
          ".rc-imageselect-tile img, .rc-imageselect-dynamic-selected img",
        );
        if (!tiles || tiles.length === 0) return false;
        return Array.from(tiles).every((img) => img.complete && img.naturalWidth > 0);
      })
      .catch(() => false);
    if (ready) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** Where each tile's centre is in the page, in CSS pixels, in the order the grid numbers them. */
export async function gridTiles(page: Page): Promise<{ x: number; y: number; width: number; height: number }[]> {
  return await page
    .evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>(
        'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]',
      );
      const doc = frame?.contentDocument;
      const outer = frame?.getBoundingClientRect();
      if (!doc || !outer) return [];
      return Array.from(doc.querySelectorAll<HTMLElement>(".rc-imageselect-tile")).map((tile) => {
        const r = tile.getBoundingClientRect();
        return { x: outer.left + r.left, y: outer.top + r.top, width: r.width, height: r.height };
      });
    })
    .catch(() => []);
}

/**
 * Clicks the tiles the answer marks, in shuffled order, with the browser's own pointer: the plan
 * moves to each centre and the click timing picks the press. The shuffle comes from the caller's
 * seed, so a run repeats exactly.
 */
export async function clickTiles(
  page: Page,
  input: HumanInput,
  tiles: readonly { x: number; y: number; width: number; height: number }[],
  answer: readonly boolean[],
  order: readonly number[],
): Promise<number> {
  let clicked = 0;
  for (const index of order) {
    if (!answer[index] || !tiles[index]) continue;
    const box = tiles[index]!;
    await input.clickIn(page, { x: box.x + box.width / 2, y: box.y + box.height / 2, width: 1, height: 1 });
    clicked += 1;
  }
  return clicked;
}

/** What the caller's decision model answers for one round: one probability per tile. */
export type TileScores = (tiles: readonly Uint8Array[], prompt: string) => Promise<readonly number[]>;

export type GridOutcome =
  | { state: "passed" }
  | { state: "failed"; why: string }
  /** The caller has no decision model for this round: it stops and says what it saw. */
  | { state: "no-model"; round: GridRound };

/**
 * One round's answer from the caller's scores: the policy's band decides, and a reload is asked
 * for when a tile stays in it. `undefined` when the score has one value per tile too few.
 */
export function roundAnswer(
  scores: readonly number[],
  tiles: number,
  { low = 0.35, high = 0.65, threshold = 0.5 }: { low?: number; high?: number; threshold?: number } = {},
): { reload: true } | { reload: false; answer: boolean[] } | undefined {
  if (scores.length !== tiles) return undefined;
  if (scores.some((p) => p >= low && p <= high)) return { reload: true };
  return { reload: false, answer: scores.map((p) => p >= threshold) };
}
