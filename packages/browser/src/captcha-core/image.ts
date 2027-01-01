/**
 * The TypeScript twin of `native/turno-captcha-core/src/image.rs`: the raster a puzzle hands the
 * page, the score of a candidate position and the answer a GeeTest slider asks for.
 *
 * The decode and the per-candidate scores come from the addon when it loaded (the decode will be
 * in the core's next step of the image work); the arithmetic of the answer, which is what the
 * oracle compares to the bit, lives here and in `slideAnswer` of the facade, so both sides agree
 * on how a pixel distance becomes a drag.
 */

/** A decoded image: a grayscale plane, one byte per pixel, row after row. */
export interface Gray {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** Why a body is not an image this core reads, or the kind it is (the decode itself is in the core). */
export function imageKind(bytes: Uint8Array): "png" | "jpeg" | "webp" | undefined {
  const at = (i: number) => bytes[i];
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "png";
  if (at(0) === 0xff && at(1) === 0xd8) return "jpeg";
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57) return "webp";
  return undefined;
}

/**
 * The score of the piece at candidate `x`: the mean normalized correlation of the piece's pixels
 * with the background's, over the piece's rows at `pieceTop`, in the background's pixels. `NaN`
 * when the window does not fit; `0` when either side has no variance.
 */
export function scoreAt(bg: Gray, piece: Gray, pieceTop: number, x: number): number {
  if (piece.width === 0 || piece.height === 0) return Number.NaN;
  if (x + piece.width > bg.width || pieceTop + piece.height > bg.height) return Number.NaN;
  let [sumP, sumP2, sumB, sumB2, sumPB] = [0, 0, 0, 0, 0];
  const n = piece.width * piece.height;
  for (let row = 0; row < piece.height; row++) {
    const pRow = row * piece.width;
    const bRow = (pieceTop + row) * bg.width + x;
    for (let col = 0; col < piece.width; col++) {
      const p = piece.pixels[pRow + col]!;
      const b = bg.pixels[bRow + col]!;
      sumP += p;
      sumP2 += p * p;
      sumB += b;
      sumB2 += b * b;
      sumPB += p * b;
    }
  }
  const cov = sumPB - (sumP * sumB) / n;
  const varP = sumP2 - (sumP * sumP) / n;
  const varB = sumB2 - (sumB * sumB) / n;
  if (varP <= 0 || varB <= 0) return 0;
  return cov / Math.sqrt(varP * varB);
}

/** The plane a `decodeGray` answer carries: `width`, `height` as little-endian u32, then the pixels. */
export function planeOf(packed: Uint8Array): Gray {
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  return { width: view.getUint32(0, true), height: view.getUint32(4, true), pixels: packed.subarray(8) };
}

/** The x with the best score between `left` and `right`, and that score. */
export function bestX(
  bg: Gray,
  piece: Gray,
  pieceTop: number,
  left: number,
  right: number,
): { x: number; score: number } | undefined {
  let best: { x: number; score: number } | undefined;
  for (let x = left; x <= right; x++) {
    const score = scoreAt(bg, piece, pieceTop, x);
    if (Number.isNaN(score)) continue;
    if (best === undefined || score > best.score) best = { x, score };
  }
  return best;
}

/**
 * The CSS px a drag has to cover: the best x minus where the piece starts, scaled by CSS px per
 * background pixel. The same arithmetic as the core's `slide_answer`, which the facade calls.
 */
export function slideDistance(bestXpx: number, startXpx: number, cssPerPx: number): number | undefined {
  if (bestXpx <= startXpx || !Number.isFinite(cssPerPx) || cssPerPx <= 0) return undefined;
  return (bestXpx - startXpx) * cssPerPx;
}
