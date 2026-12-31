/**
 * The reCAPTCHA v2 image grid: reading the widget's own answers.
 *
 * The widget names each round in its own traffic: `/recaptcha/api2/reload` carries the prompt and
 * the images it asks about, `userverify` the verdict, and `payload` the position of one tile that
 * changed. Those bodies are what the grid is read from (Captain reads them the same way).
 */

import type { Page } from "patchright-core";
import type { HumanInput } from "./human-input.js";

/** The most rounds one challenge may take, and the most reloads one round may ask for. */
export const MAX_ROUNDS = 5;
export const MAX_RELOADS = 3;

/** What one verify answered. */
export type GridVerdict = "passed" | "retry" | "next" | "unknown";

// The widget's own traffic, as its request list names it.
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

/** What the caller's decision model answers for one round: one probability per tile. */

/** Where the grid's frame is: the challenge lives in `bframe`, beside the anchor's checkbox. */
const FRAME_SELECTOR = 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]';

/** Whether the page shows the grid's frame. */
async function gridFrame(page: Page): Promise<boolean> {
  return await page
    .evaluate((selector) => Boolean(document.querySelector(selector)), FRAME_SELECTOR)
    .catch(() => false);
}

/** Waits until every tile shows: complete with a size, polled every 150 ms up to `timeoutMs`. */
async function gridReady(page: Page, timeoutMs = 4_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const ready = await page
      .evaluate((selector) => {
        const doc = document.querySelector<HTMLIFrameElement>(selector)?.contentDocument;
        const tiles = doc?.querySelectorAll<HTMLImageElement>(".rc-imageselect-tile img");
        if (!tiles || tiles.length === 0) return false;
        return Array.from(tiles).every((img) => img.complete && img.naturalWidth > 0);
      }, FRAME_SELECTOR)
      .catch(() => false);
    if (ready) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** The centre of each tile in page coordinates, in the order the grid numbers them. */
async function gridTiles(page: Page): Promise<{ x: number; y: number }[]> {
  return await page
    .evaluate((selector) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector);
      const outer = frame?.getBoundingClientRect();
      const doc = frame?.contentDocument;
      if (!outer || !doc) return [];
      return Array.from(doc.querySelectorAll<HTMLElement>(".rc-imageselect-tile")).map((tile) => {
        const r = tile.getBoundingClientRect();
        return { x: outer.left + r.left + r.width / 2, y: outer.top + r.top + r.height / 2 };
      });
    }, FRAME_SELECTOR)
    .catch(() => []);
}

/**
 * Clicks the tiles the answer marks, in the order given, with the browser's own pointer. The order
 * is the caller's (shuffled from its seed), so a run repeats exactly.
 */
async function clickTiles(
  page: Page,
  input: HumanInput,
  tiles: readonly { x: number; y: number }[],
  answer: readonly boolean[],
  order: readonly number[],
): Promise<number> {
  let clicked = 0;
  for (const index of order) {
    if (!answer[index] || !tiles[index]) continue;
    const at = tiles[index]!;
    await input.clickIn(page, { x: at.x, y: at.y, width: 1, height: 1 });
    clicked += 1;
  }
  return clicked;
}

/** One round's answer from the probabilities the caller's model gives, one per tile. */
export function roundAnswer(
  scores: readonly number[],
  tiles: number,
  { low = 0.35, high = 0.65, threshold = 0.5 }: { low?: number; high?: number; threshold?: number } = {},
): { reload: true } | { reload: false; answer: boolean[] } | undefined {
  if (scores.length !== tiles) return undefined;
  // A tile in the band is too close to guess: a fresh challenge beats a guess, as Captain does.
  if (scores.some((p) => p >= low && p <= high)) return { reload: true };
  return { reload: false, answer: scores.map((p) => p >= threshold) };
}

/** The caller's model: one probability per tile, for the round's prompt. */
/**
 * A screen that cannot read tiles (`reads` false) is not given the loop at all: without it the
 * loop would reload rounds its model can never decide, which costs the site's own budget.
 */
export interface GridScreen {
  (tiles: readonly Uint8Array[], prompt: string): Promise<readonly number[]>;
  /** Whether this screen reads tiles; only a screen that does runs the loop. */
  readonly reads?: boolean;
}

export interface GridOptions {
  page: Page;
  input: HumanInput;
  /** The reCAPTCHA widget the checkbox answered. */
  widget: { kind: string; siteKey: string };
  screen: GridScreen;
  /** A line written before each reload, after the first: a reload first on the record. */
  onReload: (reason: string) => void;
  timeoutMs?: number;
}

export type GridOutcome = { state: "passed" } | { state: "failed"; why: string };

/** The tiles of the round as the model reads them: the image bodies the widget downloaded. */
async function tileBodies(page: Page, urls: readonly string[]): Promise<Uint8Array[]> {
  const bodies = await page.evaluate(async (list: string[]) => {
    const out: string[] = [];
    for (const url of list) {
      const res = await fetch(url);
      const bytes = new Uint8Array(await res.arrayBuffer());
      let text = "";
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      out.push(btoa(text));
    }
    return out;
  }, urls as string[]);
  return bodies.map((b) => Uint8Array.from(Buffer.from(b, "base64")));
}

/** The seed-ordered indices of a round's tiles, so a run repeats exactly. */
function shuffled(count: number, round: number): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  let state = 0x9e3779b9 ^ ((round + 1) * 2654435761);
  for (let i = order.length - 1; i > 0; i--) {
    state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x6d2b79f5) >>> 0;
    const j = state % (i + 1);
    const swap = order[i]!;
    order[i] = order[j]!;
    order[j] = swap;
  }
  return order;
}

/**
 * Answers the grid, round by round: waits for its tiles, reads them from the widget's own traffic,
 * asks the caller's model, reloads when a tile lands in the band (Captain's policy), and clicks the
 * marked tiles with the browser's own pointer. The verdict decides: a pass ends it, a retry and a
 * fresh round go on while the round and reload limits hold.
 */
export async function solveGrid(options: GridOptions): Promise<GridOutcome> {
  const { page } = options;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const started = Date.now();
  let round = 0;
  let reloads = 0;
  const last: { round?: ReturnType<typeof readGridRound>; verdict?: GridVerdict } = {};
  const onResponse = (response: { url(): string; text(): Promise<string> }) => {
    const url = response.url();
    if (!isGridTraffic(url)) return;
    void response.text().then((text) => {
      if (url.includes("/reload")) last.round = readGridRound(text);
      if (url.includes("/userverify")) last.verdict = readGridVerdict(text);
    });
  };
  page.on("response", onResponse as never);
  try {
    while (round < MAX_ROUNDS && reloads < MAX_RELOADS && Date.now() - started < timeoutMs) {
      round += 1;
      if (!(await gridFrame(page)))
        return last.verdict === "passed" ? { state: "passed" } : { state: "failed", why: "the grid is gone" };
      await gridReady(page);
      const found = last.round;
      if (!found?.prompt || found.images.length === 0)
        return { state: "failed", why: "no round was read from the widget" };
      const tiles = found.images.length;
      if (tiles !== 9 && tiles !== 16) return { state: "failed", why: `a grid of ${tiles} tiles` };
      const bodies = await tileBodies(page, found.images);
      const scores = await options.screen(bodies, found.prompt);
      const answer = roundAnswer(scores, tiles);
      if (!answer || answer.reload) {
        reloads += 1;
        options.onReload(answer ? "a tile stayed in the band" : "the model answered another count");
        // The reload button: a fresh challenge beats a guess.
        await page
          .frameLocator('iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]')
          .locator("#recaptcha-reload-button")
          .click({ timeout: 5_000 })
          .catch(() => undefined);
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
        continue;
      }
      const boxes = await gridTiles(page);
      await clickTiles(page, options.input, boxes, answer.answer, shuffled(boxes.length, round));
      await page
        .frameLocator('iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]')
        .locator("#recaptcha-verify-button")
        .click({ timeout: 5_000 })
        .catch(() => undefined);
      // The verdict takes its wait; the next loop reads it.
      await new Promise<void>((resolve) => setTimeout(resolve, 2_500));
      if (last.verdict === "passed") return { state: "passed" };
      if (last.verdict === "next" || last.verdict === "retry") continue;
    }
    return last.verdict === "passed"
      ? { state: "passed" }
      : { state: "failed", why: "the grid did not accept an answer" };
  } finally {
    page.off("response", onResponse as never);
  }
}
