/**
 * The grid read's twin: the arithmetic `native/turno-captcha-core/src/vision_grid.rs` does around
 * a classifier. One image of `rows * cols` cells, each cut to the classifier's tile size and asked
 * once, the category asked kept, and the band read across the round.
 *
 * The twin has no model: the classifier is a function the caller passes, so the oracle can drive
 * both sides with the same deterministic fake. Test-time augmentation is the classifier's, as on
 * the Rust side (`TileModel::augmented` is the one place a tile is augmented); this module never
 * augments a tile itself.
 */

/** A gray plane: one byte per pixel, row-major. */
export interface Plane {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** What a read asks of the classifier: the answer for one tile, one value per category. */
export interface TileClassifier {
  /** The side, in pixels, of the tile image this classifier reads. */
  tileSize: number;
  classify(tile: Plane): number[];
}

/** The policy a read keeps: the band, the threshold and how much of the tile a crop keeps. */
export interface VisionPolicy {
  categories: number;
  bandLow: number;
  bandHigh: number;
  threshold: number;
  cropTenths: number;
}

/** What one read gives: the scores per tile, row-major, and the band's answer. */
export type GridOutcome =
  | { kind: "answered"; scores: number[]; flags: boolean[] }
  | { kind: "uncertain"; scores: number[] };

/** The band's answer for one round: one yes or no per tile, or a reload when any sits in the band
 * at or above `low` and at or below `high`, as `band_policy` decides it in the core. */
function bandPolicy(probs: number[], low: number, high: number, threshold: number): boolean[] | "reload" {
  if (probs.some((p) => p >= low && p <= high)) return "reload";
  return probs.map((p) => p >= threshold);
}

/** The most tiles one read cuts, as `MAX_TILES`. */
export const MAX_TILES = 64;
/** The most categories a classifier may answer, as `MAX_CATEGORIES`. */
export const MAX_CATEGORIES = 256;
/** The most pixels one grid image may hold, as `MAX_PIXELS`. */
export const MAX_PIXELS = 20_000_000;

/** One cell of a grid, cut and scaled to `size` square by the box filter (no gamma), as
 * `tileGrid` cuts it: each destination pixel averages the source pixels it spans. */
export function tileOf(plane: Plane, rows: number, cols: number, row: number, col: number, size: number): Plane {
  const w = Math.floor(plane.width / cols);
  const h = Math.floor(plane.height / rows);
  const pixels = new Uint8Array(size * size);
  // Where the `i`-th of `size` samples starts in `len` source pixels, and where it ends (at least
  // one pixel wide, at most the source's length).
  const start = (i: number, len: number) => Math.floor((i * len) / size);
  const end = (i: number, len: number) => Math.min(len, Math.max(start(i + 1, len), start(i, len) + 1));
  for (let y = 0; y < size; y++) {
    const y0 = start(y, h);
    const y1 = end(y, h);
    for (let x = 0; x < size; x++) {
      const x0 = start(x, w);
      const x1 = end(x, w);
      let sum = 0;
      let n = 0;
      for (let yy = row * h + y0; yy < row * h + y1; yy++) {
        for (let xx = col * w + x0; xx < col * w + x1; xx++) {
          sum += plane.pixels[yy * plane.width + xx]!;
          n++;
        }
      }
      pixels[y * size + x] = n === 0 ? 0 : Math.floor((2 * sum + n) / (2 * n));
    }
  }
  return { width: size, height: size, pixels };
}

/** The grid check, in the order the core makes it: a grid of 1 to `MAX_TILES` tiles, a category
 * inside the classifier's, a tile of at least a pixel, a category count of 1 to `MAX_CATEGORIES`,
 * three fractions 0 to 1, and the band's low under its high. */
export function checkGrid(rows: number, cols: number, category: number, size: number, policy: VisionPolicy): string | undefined {
  if (rows <= 0 || cols <= 0) return "a grid has at least one row and one column";
  if (rows * cols > MAX_TILES) return `${rows} by ${cols} is over the ${MAX_TILES} tiles a read cuts`;
  if (!Number.isInteger(category) || category < 0 || category >= policy.categories)
    return `category ${category} is past the model's ${policy.categories}`;
  if (size <= 0) return "a tile has at least one pixel";
  if (!Number.isInteger(policy.categories) || policy.categories < 1 || policy.categories > MAX_CATEGORIES)
    return `a classifier answers 1 to ${MAX_CATEGORIES} categories, not ${policy.categories}`;
  for (const v of [policy.bandLow, policy.bandHigh, policy.threshold])
    if (!Number.isFinite(v) || v < 0 || v > 1) return "the band and the threshold are fractions 0 to 1";
  if (policy.bandLow >= policy.bandHigh) return "the band's low is under its high";
  return undefined;
}

/** The image check: a plane whose size matches its header, of no more than `MAX_PIXELS`, with at
 * least one pixel per cell. */
export function checkImage(image: Plane, rows: number, cols: number): string | undefined {
  if (image.width <= 0 || image.height <= 0) return "an image has at least one pixel";
  const len = image.width * image.height;
  if (len !== image.pixels.length)
    return `a ${image.width} by ${image.height} image has ${len} pixels and its plane holds ${image.pixels.length}`;
  if (len > MAX_PIXELS) return `a ${image.width} by ${image.height} image is over the ${MAX_PIXELS} pixels a read takes`;
  if (cols > image.width || rows > image.height)
    return `a ${rows} by ${cols} grid does not fit a ${image.width} by ${image.height} image`;
  return undefined;
}

/** One read: the grid and image checks, then one classifier call per tile for the category asked,
 * then the band. Throws the core's sentence for a grid it refuses or an answer of another length. */
export function readGrid(classifier: TileClassifier, image: Plane, rows: number, cols: number, category: number, policy: VisionPolicy): GridOutcome {
  const size = classifier.tileSize;
  const refused = checkGrid(rows, cols, category, size, policy) ?? checkImage(image, rows, cols);
  if (refused) throw new Error(refused);
  const scores: number[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const answer = classifier.classify(tileOf(image, rows, cols, row, col, size));
      if (answer.length !== policy.categories)
        throw new Error(`the classifier answers ${answer.length} values and the policy expects ${policy.categories}`);
      scores.push(answer[category]!);
    }
  }
  const decision = bandPolicy(scores, policy.bandLow, policy.bandHigh, policy.threshold);
  return decision === "reload" ? { kind: "uncertain", scores } : { kind: "answered", scores, flags: decision };
}

/** The contract this twin was written against: the addon's `NATIVE_UNCERTAIN` message starts with
 * this and carries the scores after it, separated by one space each. */
export const UNCERTAIN = "NATIVE_UNCERTAIN:";
/** The code the addon puts first in a failure of the read; its message starts with it. */
export const INPUT = "NATIVE_INPUT:";
export const MODEL = "NATIVE_MODEL:";
export const RUN = "NATIVE_RUN:";
export const PANIC = "NATIVE_PANIC:";
