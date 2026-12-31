//! Scoring one grid image with a classifier that is already built.
//!
//! A player hands the page one image of `rows * cols` tiles and asks for one score per tile: the
//! probability the tile shows the category asked. This module cuts the image with the model's own
//! tile size, asks the classifier once per tile, keeps the category asked, and reads the band
//! policy across the round. A reload is not decided here: a round with a tile too close to call
//! comes back as [`GridOutcome::Uncertain`], and the caller (the TS wiring, later) reloads the page
//! for a fresh grid; nothing here reads another grid on its own.
//!
//! Test-time augmentation lives in exactly one place, `TileModel::augmented`, which
//! [`crate::vision::TileModel`]'s [`TileClassifier`] calls. A read therefore runs one call per
//! tile: four inferences for the model (upright, flip, and the centre crop of each).

use crate::image::{BandDecision, Gray, tile_grid};
use crate::vision::{VisionConfig, band_policy};

/// The most tiles one read cuts: a reCAPTCHA grid is a handful of tiles per side, and a caller
/// over this asks for work no puzzle needs.
pub const MAX_TILES: u32 = 64;

/// The most categories a classifier may answer, so the count a caller passes cannot ask a read
/// for more scores than a puzzle could name.
pub const MAX_CATEGORIES: u32 = 256;

/// The most pixels one grid image may hold, the same bound the decoder keeps ([`crate::image::
/// MAX_PIXELS`]). A header is checked against it before any bytes are indexed.
pub const MAX_PIXELS: u64 = crate::image::MAX_PIXELS;

/// The grid check before a tile is cut: at least one row and one column, no more than
/// [`MAX_TILES`], one category, a tile of at least one pixel, and a policy whose band and
/// threshold are fractions with the band's low under its high.
pub fn check_grid(
    rows: u32,
    cols: u32,
    category: usize,
    size: usize,
    config: VisionConfig,
) -> Result<(), String> {
    if rows == 0 || cols == 0 {
        return Err("a grid has at least one row and one column".to_string());
    }
    if u64::from(rows) * u64::from(cols) > u64::from(MAX_TILES) {
        return Err(format!(
            "{rows} by {cols} is over the {MAX_TILES} tiles a read cuts"
        ));
    }
    if category >= config.categories {
        return Err(format!(
            "category {category} is past the model's {}",
            config.categories
        ));
    }
    if size == 0 {
        return Err("a tile has at least one pixel".to_string());
    }
    if config.categories == 0 || config.categories as u64 > u64::from(MAX_CATEGORIES) {
        return Err(format!(
            "a classifier answers 1 to {MAX_CATEGORIES} categories, not {}",
            config.categories
        ));
    }
    let fraction = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
    if !(fraction(config.band_low) && fraction(config.band_high) && fraction(config.threshold)) {
        return Err("the band and the threshold are fractions 0 to 1".to_string());
    }
    if config.band_low >= config.band_high {
        return Err("the band's low is under its high".to_string());
    }
    Ok(())
}

/// The image check: a gray plane whose header agrees with its size, no larger than
/// [`MAX_PIXELS`], and with at least one pixel per cell so every tile is cut.
pub fn check_image(image: &Gray, rows: u32, cols: u32) -> Result<(), String> {
    let len = u64::from(image.width) * u64::from(image.height);
    if image.width == 0 || image.height == 0 {
        return Err("an image has at least one pixel".to_string());
    }
    if len != image.pixels.len() as u64 {
        return Err(format!(
            "a {} by {} image has {len} pixels and its plane holds {}",
            image.width,
            image.height,
            image.pixels.len()
        ));
    }
    if len > MAX_PIXELS {
        return Err(format!(
            "a {} by {} image is over the {MAX_PIXELS} pixels a read takes",
            image.width, image.height
        ));
    }
    if cols > image.width || rows > image.height {
        return Err(format!(
            "a {rows} by {cols} grid does not fit a {} by {} image",
            image.width, image.height
        ));
    }
    Ok(())
}

/// What one read gives: one score per tile, row-major, and what the band makes of the round.
#[derive(Debug, Clone, PartialEq)]
pub enum GridOutcome {
    /// Every tile is clear of the band: the scores, and one yes or no per tile.
    Answered { scores: Vec<f64>, flags: Vec<bool> },
    /// At least one tile sits in the band, so the round is no answer. The page's next move is a
    /// fresh grid.
    Uncertain { scores: Vec<f64> },
}

impl GridOutcome {
    /// The scores of the round, row-major, answered or not.
    pub fn scores(&self) -> &[f64] {
        match self {
            Self::Answered { scores, .. } | Self::Uncertain { scores } => scores,
        }
    }
}

/// What a read asks of the classifier: the answer for one tile image, one value per category in
/// the model's order, clipped to 0 to 1. [`crate::vision::TileModel`] answers with
/// `augmented`, the one place a tile is run over its test-time variations.
pub trait TileClassifier {
    /// The side, in pixels, of the tile image this classifier reads.
    fn tile_size(&self) -> usize;

    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String>;
}

impl TileClassifier for crate::vision::TileModel {
    fn tile_size(&self) -> usize {
        crate::vision::TileModel::tile_size(self)
    }

    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        self.augmented(tile)
    }
}

/// One read of a grid: cuts every cell to the classifier's tile size and asks it once per tile,
/// keeping the category asked. The classifier's answer is checked against the policy's category
/// count before anything else is read.
pub fn read_grid(
    classifier: &impl TileClassifier,
    image: &Gray,
    rows: u32,
    cols: u32,
    category: usize,
    config: VisionConfig,
) -> Result<GridOutcome, String> {
    let size = classifier.tile_size();
    check_grid(rows, cols, category, size, config)?;
    check_image(image, rows, cols)?;
    let count = (u64::from(rows) * u64::from(cols)) as usize;
    let mut scores = Vec::with_capacity(count);
    for row in 0..rows {
        for col in 0..cols {
            let tile = tile_grid(image, rows, cols, row, col, size as u32)
                .ok_or_else(|| format!("the cell at row {row}, column {col} cuts no tile"))?;
            let answer = classifier.classify(&tile)?;
            if answer.len() != config.categories {
                return Err(format!(
                    "the classifier answers {} values and the policy expects {}",
                    answer.len(),
                    config.categories
                ));
            }
            scores.push(answer[category]);
        }
    }
    if scores.len() != count {
        return Err(format!(
            "{rows} by {cols} is {count} tiles and {} were read",
            scores.len()
        ));
    }
    let decision = band_policy(
        &scores,
        config.band_low,
        config.band_high,
        config.threshold,
    );
    Ok(match decision {
        BandDecision::Answer(flags) => GridOutcome::Answered { scores, flags },
        BandDecision::Reload => GridOutcome::Uncertain { scores },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(categories: usize) -> VisionConfig {
        VisionConfig {
            categories,
            ..VisionConfig::default()
        }
    }

    #[test]
    fn a_grid_is_checked_before_anything_is_cut() {
        let c = config(17);
        assert!(check_grid(0, 3, 0, 32, c).is_err());
        assert!(check_grid(3, 0, 0, 32, c).is_err());
        assert!(check_grid(9, 9, 0, 32, c).is_err());
        assert!(check_grid(4, 4, 17, 32, c).is_err());
        assert!(check_grid(4, 4, 0, 0, c).is_err());
        assert!(check_grid(4, 4, 16, 32, c).is_ok());
        assert!(check_grid(8, 8, 0, 32, c).is_ok());
        let upside = VisionConfig {
            band_low: 0.7,
            ..c
        };
        assert!(check_grid(1, 1, 0, 32, upside).is_err());
        let nan = VisionConfig {
            threshold: f64::NAN,
            ..c
        };
        assert!(check_grid(1, 1, 0, 32, nan).is_err());
    }

    #[test]
    fn an_image_is_checked_against_its_header_and_the_pixel_bound() {
        let one = Gray {
            width: 4,
            height: 4,
            pixels: vec![0; 16],
        };
        assert!(check_image(&one, 2, 2).is_ok());
        assert!(check_image(&one, 5, 1).is_err(), "more rows than pixels");
        let short = Gray {
            width: 4,
            height: 4,
            pixels: vec![0; 15],
        };
        assert!(check_image(&short, 1, 1).is_err(), "a short plane");
        let empty = Gray {
            width: 0,
            height: 0,
            pixels: Vec::new(),
        };
        assert!(check_image(&empty, 1, 1).is_err());
        // A header past MAX_PIXELS is refused before any pixel is indexed, with no overflow in
        // the multiply of two u32 sides.
        let huge = Gray {
            width: u32::MAX,
            height: u32::MAX,
            pixels: Vec::new(),
        };
        let err = check_image(&huge, 1, 1).unwrap_err();
        assert!(err.contains("over the"), "{err}");
    }
}
