/**
 * The reCAPTCHA v2 image grid: reading the widget's own answers.
 *
 * The widget names each round in its own traffic: `/recaptcha/api2/reload` carries the prompt and
 * the images it asks about, `userverify` the verdict, and `payload` the position of one tile that
 * changed. Those bodies are what the grid is read from (Captain reads them the same way). The
 * clicks and the round loop come with the decision model, in stage D's next piece.
 */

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
/** The most rounds one challenge may take (Captain's limit). */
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
