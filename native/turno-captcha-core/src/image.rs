//! Images a puzzle hands the page: the raster it draws its background and its piece on, and the
//! answer a GeeTest slider asks for (how far, in CSS px, the piece has to move).
//!
//! The images arrive as the bytes the widget already downloaded (a PNG or a JPEG body), so the
//! core decodes them itself: a grayscale plane per image, the piece's top edge compared down the
//! background for each candidate x by normalized cross-correlation, and the x with the best score.
//! The scan is the one Captain reads from its contour step, reduced to what a core with no model
//! can do well: a single pass over the piece's rows, normalized per column, and a second opinion
//! only when the best score is close to a runner-up.
//!
//! The twin is `packages/browser/src/captcha-core/image.ts`: it holds the arithmetic of the
//! device-independent answer (each candidate's score as an f64) and calls the addon for the
//! decode and the per-candidate scores, so the oracle compares the answer both compute.

/// A decoded image: a grayscale plane, `width` by `height` pixels, one byte per pixel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gray {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// The image's format from its first bytes, or `None` when it is none of the three.
pub fn format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8]) {
        Some("jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else {
        None
    }
}

/// The largest image the core decodes: a puzzle's piece and background are a few hundred
/// kilobytes, and a body over this is refused before it is expanded (a claimed size is a way to
/// ask a process for memory it does not have).
pub const MAX_PIXELS: u64 = 20_000_000;

/// A PNG, a JPEG or a WebP body, decoded to [`Gray`] with the luma of its pixels, or why not.
pub fn decode(bytes: &[u8]) -> Result<Gray, String> {
    let kind = format(bytes).ok_or_else(|| "not a PNG, a JPEG or a WebP image".to_string())?;
    let format = match kind {
        "png" => image::ImageFormat::Png,
        "jpeg" => image::ImageFormat::Jpeg,
        _ => image::ImageFormat::WebP,
    };
    let decoded = image::ImageReader::with_format(std::io::Cursor::new(bytes), format)
        .decode()
        .map_err(|e| format!("{kind}: {e}"))?;
    let (width, height) = (decoded.width(), decoded.height());
    if width == 0 || height == 0 {
        return Err(format!("{kind}: no pixels"));
    }
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(format!(
            "{kind}: {width} by {height} pixels, over the {MAX_PIXELS} the core decodes"
        ));
    }
    let luma = decoded.to_luma8();
    Ok(Gray {
        width,
        height,
        pixels: luma.into_raw(),
    })
}

/// A point on a plane.
pub type Pair = [f64; 2];

/// The score of the piece at candidate `x`: the mean normalized correlation of the piece's pixels
/// with the background's, over the piece's rows at `piece_top`. `bg` and `piece` are the planes,
/// and `x` is in the background's pixels. `NaN` when the window does not fit.
pub fn score_at(bg: &Gray, piece: &Gray, piece_top: u32, x: u32) -> f64 {
    if piece.width == 0
        || piece.height == 0
        || x + piece.width > bg.width
        || piece_top + piece.height > bg.height
    {
        return f64::NAN;
    }
    let mut sum_p = 0.0f64;
    let mut sum_p2 = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut sum_b2 = 0.0f64;
    let mut sum_pb = 0.0f64;
    let n = f64::from(piece.width) * f64::from(piece.height);
    for row in 0..piece.height {
        let p_row = row * piece.width;
        let b_row = (piece_top + row) * bg.width + x;
        for col in 0..piece.width {
            let p = f64::from(piece.pixels[(p_row + col) as usize]);
            let b = f64::from(bg.pixels[(b_row + col) as usize]);
            sum_p += p;
            sum_p2 += p * p;
            sum_b += b;
            sum_b2 += b * b;
            sum_pb += p * b;
        }
    }
    let cov = sum_pb - sum_p * sum_b / n;
    let var_p = sum_p2 - sum_p * sum_p / n;
    let var_b = sum_b2 - sum_b * sum_b / n;
    if var_p <= 0.0 || var_b <= 0.0 {
        return 0.0;
    }
    cov / libm::sqrt(var_p * var_b)
}

/// The x (in the background's pixels) the piece has to move to, and its best score: the highest
/// [`score_at`] over the range a slider can reach, `left` to `right` inclusive. `None` when no
/// candidate fits or every score is `NaN`.
pub fn best_x(
    bg: &Gray,
    piece: &Gray,
    piece_top: u32,
    left: u32,
    right: u32,
) -> Option<(u32, f64)> {
    let mut best: Option<(u32, f64)> = None;
    for x in left..=right {
        let score = score_at(bg, piece, piece_top, x);
        if score.is_nan() {
            continue;
        }
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((x, score));
        }
    }
    best
}

/// The CSS px a drag has to cover: the best x minus where the piece starts, scaled by the ratio
/// of CSS px to background pixels the page reports. A negative answer (the piece starts past the
/// answer) is not a drag: `None`.
pub fn slide_answer(best_x_px: u32, start_x_px: u32, css_per_px: f64) -> Option<f64> {
    if best_x_px <= start_x_px || !css_per_px.is_finite() || css_per_px <= 0.0 {
        return None;
    }
    Some(f64::from(best_x_px - start_x_px) * css_per_px)
}

/// Captain's outline scan, reduced to a core with no model: the piece's left column is compared
/// against every column of the background, the columns whose difference stays under the threshold
/// form runs, and the run that starts the piece is the answer. `CLEAR_GAP` is the fraction below
/// which a run counts as clear of others; a scan with no clear run falls back to the best score.
pub const CONTOUR_TOLERANCE: u8 = 40;
pub const CLEAR_GAP: f64 = 0.1;

/// The difference between the piece's left column and the background's column at `x`, as the mean
/// absolute difference of its pixels at `piece_top`. `255` (the worst) when the column does not fit.
pub fn column_difference(bg: &Gray, piece: &Gray, piece_top: u32, x: u32) -> f64 {
    if piece.height == 0 || x >= bg.width || piece_top + piece.height > bg.height {
        return 255.0;
    }
    let mut sum = 0u32;
    for row in 0..piece.height {
        let p = u32::from(piece.pixels[(row * piece.width) as usize]);
        let b = u32::from(bg.pixels[((piece_top + row) * bg.width + x) as usize]);
        sum += p.abs_diff(b);
    }
    f64::from(sum) / f64::from(piece.height)
}

/// The runs of columns whose difference to the piece's left edge is under `tolerance`, as
/// `[start, end]` inclusive.
pub fn column_runs(bg: &Gray, piece: &Gray, piece_top: u32, tolerance: u8) -> Vec<(u32, u32)> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    let mut start: Option<u32> = None;
    for x in 0..bg.width {
        let fits = piece_top + piece.height <= bg.height;
        let close = fits && column_difference(bg, piece, piece_top, x) <= f64::from(tolerance);
        match (close, start) {
            (true, None) => start = Some(x),
            (false, Some(s)) => {
                runs.push((s, x - 1));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(s) = start {
        runs.push((s, bg.width - 1));
    }
    runs
}

/// The outline's answer: the first run that starts clear of `left` (the leftmost column a slider
/// can reach) and whose gap to the next one is above [`CLEAR_GAP`] times the piece's width, so a
/// background with repeated texture does not answer for the piece.
/// A tile of a grid, cut from `gray` and scaled to `size` square (a box filter, no gamma). The
/// grid divides the image evenly; a cell outside it, or a tile of no size, is `None`.
pub fn tile_grid(gray: &Gray, rows: u32, cols: u32, row: u32, col: u32, size: u32) -> Option<Gray> {
    if rows == 0 || cols == 0 || size == 0 || row >= rows || col >= cols {
        return None;
    }
    let w = gray.width / cols;
    let h = gray.height / rows;
    if w == 0 || h == 0 {
        return None;
    }
    // Each destination pixel averages the source pixels it covers. Averages round to nearest over
    // the tile's covered samples, not per source pixel: a half-dark sample would else round down.
    let pixels = (0..size)
        .flat_map(|y| {
            let (y0, y1) = span(y, size, h);
            (0..size).map(move |x| {
                let (x0, x1) = span(x, size, w);
                let mut sum = 0u32;
                let mut n = 0u32;
                for yy in (row * h + y0)..(row * h + y1) {
                    for xx in (col * w + x0)..(col * w + x1) {
                        sum += u32::from(gray.pixels[(yy * gray.width + xx) as usize]);
                        n += 1;
                    }
                }
                if n == 0 {
                    0
                } else {
                    ((2 * sum + n) / (2 * n)) as u8
                }
            })
        })
        .collect();
    Some(Gray {
        width: size,
        height: size,
        pixels,
    })
}

/// Where the `i`-th of `size` samples starts in `len` source pixels, and where it ends (equal when
/// there is nothing to read).
fn span(i: u32, size: u32, len: u32) -> (u32, u32) {
    (
        col_y(i, size, len),
        col_y(i + 1, size, len)
            .max(col_y(i, size, len) + 1)
            .min(len),
    )
}

/// The index in the source a destination index maps to when `size` samples cover `len` pixels.
fn col_y(i: u32, size: u32, len: u32) -> u32 {
    ((u64::from(i) * u64::from(len)) / u64::from(size)) as u32
}

/// What the band policy does with a round: answer every tile, or ask for a fresh challenge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BandDecision {
    Answer(Vec<bool>),
    Reload,
}

/// Captain's decision for one round: a probability inside `[low, high]` is too close to guess, so
/// the round reloads; otherwise each one is a yes at `threshold` or above.
pub fn band_policy(probs: &[f64], low: f64, high: f64, threshold: f64) -> BandDecision {
    if probs.iter().any(|&p| p >= low && p <= high) {
        return BandDecision::Reload;
    }
    BandDecision::Answer(probs.iter().map(|&p| p >= threshold).collect())
}

/// The copy of a tile a flipped model reads.
pub fn flip_horizontal(gray: &Gray) -> Gray {
    let mut out = Gray {
        width: gray.width,
        height: gray.height,
        pixels: gray.pixels.clone(),
    };
    for y in 0..gray.height {
        for x in 0..gray.width {
            out.pixels[(y * gray.width + x) as usize] =
                gray.pixels[(y * gray.width + (gray.width - 1 - x)) as usize];
        }
    }
    out
}

/// The centre crop of a tile, `fraction_tenths` tenths of its size, scaled back to its size.
pub fn center_crops(gray: &Gray, fraction_tenths: u32) -> Option<Gray> {
    if fraction_tenths == 0 || fraction_tenths > 10 || gray.width < 2 || gray.height < 2 {
        return None;
    }
    let cw = (gray.width * fraction_tenths / 10).max(1);
    let ch = (gray.height * fraction_tenths / 10).max(1);
    let ox = (gray.width - cw) / 2;
    let oy = (gray.height - ch) / 2;
    let mut pixels = Vec::with_capacity((gray.width * gray.height) as usize);
    for y in 0..gray.height {
        let sy = oy + (y * ch / gray.height).min(ch - 1);
        for x in 0..gray.width {
            let sx = ox + (x * cw / gray.width).min(cw - 1);
            pixels.push(gray.pixels[(sy * gray.width + sx) as usize]);
        }
    }
    Some(Gray {
        width: gray.width,
        height: gray.height,
        pixels,
    })
}

/// The mean of a tile's probabilities over its variations, as test-time augmentation reads them.
pub fn tta_average(probs: &[f64]) -> f64 {
    if probs.is_empty() {
        return 0.0;
    }
    probs.iter().sum::<f64>() / probs.len() as f64
}

pub fn contour_answer(runs: &[(u32, u32)], piece_width: u32, left: u32) -> Option<u32> {
    let clear = CLEAR_GAP * f64::from(piece_width);
    // The first run that starts clear of `left` (the leftmost column a slider reaches, so a run at
    // the piece's own edge is the piece itself) and is not crowded by the run after it: a gap over
    // a tenth of the piece's width, or no run after it at all (nothing else to confuse it with).
    for (i, run) in runs.iter().enumerate() {
        if run.0 < left {
            continue;
        }
        let start = run.0;
        match runs.get(i + 1) {
            Some(next) if (next.0 as i64 - run.1 as i64 - 1) as f64 <= clear => continue,
            _ => return Some(start + piece_width / 2),
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plane(width: u32, height: u32, f: impl Fn(u32, u32) -> u8) -> Gray {
        let mut pixels = Vec::with_capacity((width * height) as usize);
        for y in 0..height {
            for x in 0..width {
                pixels.push(f(x, y));
            }
        }
        Gray {
            width,
            height,
            pixels,
        }
    }

    #[test]
    fn the_piece_is_found_where_the_background_holds_it() {
        // A background whose left half is a gradient and whose right half repeats a small pattern;
        // the piece is the pattern cut out of the right half.
        let bg = plane(120, 60, |x, y| {
            if x < 60 {
                (x * 3 + y) as u8
            } else {
                ((x * 7 + y * 13) % 251) as u8
            }
        });
        let piece = plane(20, 20, |x, y| (((x + 70) * 7 + (y + 20) * 13) % 251) as u8);
        let (x, score) = best_x(&bg, &piece, 20, 0, 100).unwrap();
        assert_eq!(x, 70);
        assert!(score > 0.99, "score {score}");
    }

    #[test]
    fn a_candidate_that_does_not_fit_is_skipped() {
        // The background is 28 wide and 30 tall, so a 20 wide piece fits from x 0 to 8 and its
        // rows from 0 to 10; a candidate that runs off the right edge or the bottom is skipped
        // rather than scored. The piece holds few distinct values, so the best score is exact.
        let bg = plane(28, 30, |x, y| (((x * 13) ^ (y * 7)) % 5) as u8 * 51);
        let piece = plane(20, 20, |x, y| (((x * 13) ^ (y * 7)) % 5) as u8 * 51);
        assert!(score_at(&bg, &piece, 0, 9).is_nan());
        assert!(score_at(&bg, &piece, 11, 0).is_nan());
        assert!(best_x(&bg, &piece, 0, 9, 20).is_none());
        assert_eq!(best_x(&bg, &piece, 0, 0, 8).unwrap().0, 0);
    }

    #[test]
    fn the_outline_finds_the_run_the_piece_starts() {
        // The background's column 70 is the piece's left column; every other column differs by
        // more than the tolerance, so the scan sees the piece's own run and nothing else.
        let piece = plane(20, 20, |_x, y| (y * 13 % 251) as u8);
        let mut background = plane(120, 40, |_x, y| (y * 13 % 251) as u8);
        for row in 0..40 {
            for col in 0..120 {
                if col != 70 {
                    background.pixels[(row * 120 + col) as usize] = ((col * 11 + row) % 251) as u8;
                }
            }
        }
        let runs = column_runs(&background, &piece, 0, CONTOUR_TOLERANCE);
        assert_eq!(runs, vec![(70, 70)], "runs {runs:?}");
        // The answer is the middle of the run's start; a run under `left` is skipped; a run with
        // nothing after it answers (nothing else can be confused with it), a crowded one does not.
        assert_eq!(contour_answer(&runs, 20, 0), Some(80));
        assert_eq!(contour_answer(&runs, 20, 80), None);
        assert_eq!(
            contour_answer(&[(70, 70), (76, 78), (96, 99)], 20, 0),
            Some(80)
        );
        assert_eq!(contour_answer(&[(70, 70), (78, 80)], 20, 70), Some(80));
        assert_eq!(contour_answer(&[(70, 70), (96, 99)], 20, 70), Some(80));
        assert_eq!(contour_answer(&[(70, 70), (96, 99)], 20, 0), Some(80));
        assert_eq!(
            contour_answer(&[(50, 52), (70, 70), (78, 80), (96, 99)], 20, 55),
            Some(80)
        );
        assert_eq!(contour_answer(&[(50, 52), (96, 99)], 20, 0), Some(60));
    }

    #[test]
    fn the_answer_is_the_css_distance_a_drag_covers() {
        assert_eq!(slide_answer(172, 40, 1.0), Some(132.0));
        assert_eq!(slide_answer(172, 40, 0.5), Some(66.0));
        assert_eq!(slide_answer(40, 40, 1.0), None);
        assert_eq!(slide_answer(30, 40, 1.0), None);
        assert_eq!(slide_answer(50, 1, 0.0), None);
        assert_eq!(slide_answer(50, 1, f64::NAN), None);
    }

    #[test]
    fn an_unknown_image_is_a_sentence_not_a_panic() {
        assert_eq!(format(b""), None);
        assert_eq!(format(b"GIF89a"), None);
        assert_eq!(format(b"\x89PNG\r\n\x1a\nrest"), Some("png"));
        assert_eq!(format(&[0xFF, 0xD8, 0xFF, 0xD9]), Some("jpeg"));
        assert!(decode(b"").is_err());
        // A header that says PNG but holds no image: the decoder says so, and nothing panics.
        assert!(
            decode(b"\x89PNG\r\n\x1a\ntruncated")
                .unwrap_err()
                .contains("png")
        );
    }

    #[test]
    fn a_png_decodes_to_its_luma() {
        // Two columns, black and white: the luma of each is exact whatever the encoder's gamma.
        let mut png = Vec::new();
        {
            use image::ImageEncoder;
            let encoder = image::codecs::png::PngEncoder::new(&mut png);
            encoder
                .write_image(
                    &[0u8, 0, 0, 255, 255, 255],
                    2,
                    1,
                    image::ExtendedColorType::Rgb8,
                )
                .unwrap();
        }
        let gray = decode(&png).expect("a two pixel PNG decodes");
        assert_eq!((gray.width, gray.height), (2, 1));
        assert_eq!(gray.pixels.len(), 2);
        assert!(gray.pixels[0] < 16, "black column {}", gray.pixels[0]);
        assert!(gray.pixels[1] > 239, "white column {}", gray.pixels[1]);
    }

    /// A tile of a grid, cut and scaled the way the classifier reads it: `size` square, each side
    /// averaged over the pixels it covers (a box filter; no gamma, because the model was trained on
    /// the same path).
    #[test]
    fn a_tile_is_cut_scaled_and_the_band_policy_reads_it() {
        // A 4 by 4 image, its top-right 2 by 2 black and the rest white: rows 0 and 1, columns 2
        // and 3, the first cell the grid scans and the last one.
        let mut pixels = vec![255u8; 16];
        for (i, p) in pixels.iter_mut().enumerate() {
            let (x, y) = (i % 4, i / 4);
            if x >= 2 && y < 2 {
                *p = 0;
            }
        }
        let gray = Gray {
            width: 4,
            height: 4,
            pixels,
        };
        let tile = tile_grid(&gray, 2, 2, 0, 0, 4).expect("a 2 by 2 grid cuts four 2 by 2 tiles");
        assert_eq!((tile.width, tile.height), (4, 4));
        assert!(
            tile.pixels.iter().all(|&v| v > 239),
            "the top-left tile is the white one: {:?}",
            tile.pixels
        );
        let black = tile_grid(&gray, 2, 2, 0, 1, 4).expect("the cell on the right is there");
        assert!(
            black.pixels.iter().all(|&v| v < 16),
            "the black tile stays black"
        );
        let white = tile_grid(&gray, 2, 2, 1, 0, 4).expect("the bottom tile is there");
        assert!(
            white.pixels.iter().all(|&v| v > 239),
            "the white tile stays white"
        );
        assert!(
            tile_grid(&gray, 2, 2, 2, 0, 4).is_none(),
            "a cell outside the grid is no tile"
        );
        assert!(
            tile_grid(&gray, 2, 2, 0, 0, 0).is_none(),
            "a tile of no size is no tile"
        );
    }

    #[test]
    fn the_band_policy_reloads_before_it_guesses() {
        // Two clear tiles and one in the band: a reload, as Captain does, is better than a guess.
        assert_eq!(
            band_policy(&[0.95, 0.5, 0.02], 0.35, 0.65, 0.5),
            BandDecision::Reload
        );
        // Nothing in the band: the threshold decides every tile.
        assert_eq!(
            band_policy(&[0.95, 0.2, 0.02], 0.35, 0.65, 0.5),
            BandDecision::Answer(vec![true, false, false])
        );
        // The edges of the band count as in it.
        assert_eq!(band_policy(&[0.35], 0.35, 0.65, 0.5), BandDecision::Reload);
        assert_eq!(band_policy(&[0.65], 0.35, 0.65, 0.5), BandDecision::Reload);
        // A tile exactly at the threshold is a yes; the band's inside decides first.
        assert_eq!(
            band_policy(&[0.5], 0.0, 0.1, 0.5),
            BandDecision::Answer(vec![true])
        );
        assert_eq!(
            band_policy(&[], 0.35, 0.65, 0.5),
            BandDecision::Answer(vec![])
        );
    }

    #[test]
    fn tta_averages_the_flipped_copy_and_the_two_crops() {
        // The copies of one tile: upright, flipped, and the two centre crops.
        let upright = Gray {
            width: 2,
            height: 2,
            pixels: vec![0, 64, 128, 255],
        };
        let flipped = flip_horizontal(&upright);
        assert_eq!(flipped.pixels, vec![64, 0, 255, 128]);
        // A tile larger than the crop: the centre half, scaled back up, keeps the middle of each side.
        let wide = Gray {
            width: 4,
            height: 4,
            pixels: (0..16).map(|i| (i * 16) as u8).collect(),
        };
        let crops = center_crops(&wide, 5).expect("a 4 by 4 tile has a half-size centre crop");
        assert_eq!((crops.width, crops.height), (4, 4));
        assert_eq!(
            crops.pixels[0], wide.pixels[5],
            "the first pixel reads the crop's corner"
        );
        assert_eq!(
            crops.pixels[15], wide.pixels[10],
            "the last pixel reads the crop's far corner"
        );
        // A copy of one probability per variation, averaged: (0.9 + 0.7) / 2.
        assert!((tta_average(&[0.9, 0.7]) - 0.8).abs() < 1e-9);
        assert!((tta_average(&[]) - 0.0).abs() < 1e-9);
    }
}
