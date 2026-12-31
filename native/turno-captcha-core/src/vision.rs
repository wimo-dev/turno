//! Local tile inference for the reCAPTCHA grid and GeeTest's image types, on tract.
//!
//! The classifier is a multi-label ONNX model: `[1, 3, size, size]` float input in 0 to 1, one
//! calibrated probability per category out. The core preprocesses the tile (its `image` module cuts
//! and scales it), runs the graph, and hands the probabilities to the band policy, which reloads a
//! round rather than guess, as Captain does.
//!
//! The weights are never shipped: the person installs a file whose SHA-256 is pinned, and this
//! module only refuses a model whose size or output the caller did not pin. The feature is off by
//! default (`vision`), so the addon without it builds as before.

use std::path::Path;

use tract_onnx::prelude::*;

use crate::image::{
    BandDecision, Gray, band_policy, center_crops, flip_horizontal, tile_grid, tta_average,
};

/// The size a tile is scaled to before the classifier reads it.
pub const TILE_SIZE: usize = 224;

/// What the classifier and the policy need to read one round.
#[derive(Debug, Clone, Copy)]
pub struct VisionConfig {
    /// How many categories the model answers, in the order of its output.
    pub categories: usize,
    /// Below this probability a tile is too close to say, so the round reloads.
    pub band_low: f64,
    /// Above this probability the same.
    pub band_high: f64,
    /// At or above this probability a tile is a yes.
    pub threshold: f64,
    /// The scale of test-time augmentation's crops, in tenths of the tile.
    pub crop_tenths: u32,
}

impl Default for VisionConfig {
    fn default() -> Self {
        // Captain's numbers: the band 0.35 to 0.65, threshold 0.5, and a half-size centre crop.
        Self {
            categories: 17,
            band_low: 0.35,
            band_high: 0.65,
            threshold: 0.5,
            crop_tenths: 5,
        }
    }
}

/// One round's reading: the probabilities per tile and category, and what the policy makes of them.
#[derive(Debug, Clone)]
pub struct VisionRound {
    /// `rows * cols` tiles, each with one probability per category.
    pub probabilities: Vec<Vec<f64>>,
    /// The answer for the category asked, or a reload when a tile stayed in the band.
    pub decision: BandDecision,
}

/// The tile classifier: an ONNX graph already turned into a typed model, run one tile at a time.
pub struct TileModel {
    model: std::sync::Arc<TypedRunnableModel>,
    config: VisionConfig,
    size: usize,
}

impl TileModel {
    /// Loads an ONNX file, pins its input to `[1, 3, size, size]` and its output to one probability
    /// per category, and keeps the policy the caller stays with. An input or an output the caller
    /// did not expect is refused, so a model installed by mistake names itself instead of guessing.
    pub fn from_path(path: &Path, size: usize, config: VisionConfig) -> Result<Self, String> {
        if size == 0 {
            return Err("a model reads tiles of at least one pixel".to_string());
        }
        let model = tract_onnx::onnx()
            .model_for_path(path)
            .map_err(|e| format!("the model file was not read: {e}"))?
            .with_input_fact(0, f32::fact([1, 3, size, size]).into())
            .map_err(|e| format!("the model's input is not [1, 3, {size}, {size}]: {e}"))?
            .into_optimized()
            .map_err(|e| format!("the model was not optimised: {e}"))?
            .into_runnable()
            .map_err(|e| format!("the model was not runnable: {e}"))?;
        Ok(Self {
            model,
            config,
            size,
        })
    }

    /// A second handle on the same loaded graph (the plan is held in an `Arc`, so this costs a
    /// pointer), for a cache that keeps the model between calls.
    pub fn handle(&self) -> Self {
        Self {
            model: self.model.clone(),
            config: self.config,
            size: self.size,
        }
    }

    /// The side, in pixels, of the square tile the model reads.
    pub fn tile_size(&self) -> usize {
        self.size
    }

    /// One image's probabilities, in the model's category order, clipped to 0 to 1 (a model whose
    /// head is not a sigmoid answers outside it). One inference.
    pub fn probabilities(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        let input = tile_input(tile, self.size);
        let tensor = tract_ndarray::Array4::from_shape_vec((1, 3, self.size, self.size), input)
            .map_err(|e| format!("the tile has not {0} x {0} pixels: {e}", self.size))?;
        let outputs = self
            .model
            .run(tvec!(tensor.into_tvalue()))
            .map_err(|e| format!("the model did not run: {e}"))?;
        let first = outputs.first().ok_or("the model answered nothing")?;
        let view = first
            .to_plain_array_view::<f32>()
            .map_err(|e| format!("the model's answer is not floats: {e}"))?;
        let out: Vec<f64> = view.iter().map(|&p| p.clamp(0.0, 1.0)).collect();
        if out.len() != self.config.categories {
            return Err(format!(
                "the model answers {} values and the policy expects {}",
                out.len(),
                self.config.categories
            ));
        }
        Ok(out)
    }

    /// A tile's probabilities averaged over its test-time variations: the upright tile, its flip,
    /// and the centre crop of each. This is the only place a grid read is augmented; the tile
    /// classifier of `vision_grid` calls it once per tile.
    pub fn augmented(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        let variants = tta_tiles(tile, self.config.crop_tenths);
        let mut sums = vec![0.0f64; self.config.categories];
        let mut n = 0.0;
        for variant in &variants {
            let probs = self.probabilities(variant)?;
            for (sum, p) in sums.iter_mut().zip(probs.iter()) {
                *sum += p;
            }
            n += 1.0;
        }
        Ok(sums.into_iter().map(|s| s / n).collect())
    }

    /// Reads a whole grid: `rows * cols` tiles in order, each averaged over its variations, and the
    /// policy's answer for the category asked (a reload when a tile stayed in the band).
    pub fn read_grid(
        &self,
        image: &Gray,
        rows: u32,
        cols: u32,
        category: usize,
    ) -> Result<VisionRound, String> {
        if category >= self.config.categories {
            return Err(format!(
                "category {category} is past the model's {}",
                self.config.categories
            ));
        }
        let mut probabilities = Vec::with_capacity((rows * cols) as usize);
        for tile in grid_tiles(image, rows, cols, self.size as u32) {
            probabilities.push(self.augmented(&tile)?);
        }
        let asked: Vec<f64> = probabilities.iter().map(|p| p[category]).collect();
        let decision = round_decision(&asked, self.config);
        Ok(VisionRound {
            probabilities,
            decision,
        })
    }
}

/// A tile as the model reads it: `size` square, the same three channels, 0 to 1.
pub fn tile_input(tile: &Gray, size: usize) -> Vec<f32> {
    tile.pixels
        .iter()
        .map(|&v| f32::from(v) / 255.0)
        .flat_map(|v| [v, v, v])
        .take(size * size * 3)
        .collect()
}

/// The variations of one tile that test-time augmentation averages: upright, flipped, and the two
/// centre crops of each.
pub fn tta_tiles(tile: &Gray, crop_tenths: u32) -> Vec<Gray> {
    let flipped = flip_horizontal(tile);
    let mut out = vec![tile.clone(), flipped.clone()];
    if let Some(crop) = center_crops(tile, crop_tenths) {
        out.push(crop);
    }
    if let Some(crop) = center_crops(&flipped, crop_tenths) {
        out.push(crop);
    }
    out
}

/// The policy for a whole round: every tile's probability for the category asked, averaged over
/// its test-time variations first. Reload beats a guess, so one tile in the band reloads.
pub fn round_decision(per_tile: &[f64], config: VisionConfig) -> BandDecision {
    band_policy(
        per_tile,
        config.band_low,
        config.band_high,
        config.threshold,
    )
}

/// Averages one category's probabilities over a tile's variations.
pub fn average_over_variations(probs: &[Vec<f64>], category: usize) -> f64 {
    let asked: Vec<f64> = probs
        .iter()
        .filter_map(|p| p.get(category).copied())
        .collect();
    tta_average(&asked)
}

/// Cuts a grid into tiles of `size` and reads them in row-major order, as the grid numbers them.
pub fn grid_tiles(image: &Gray, rows: u32, cols: u32, size: u32) -> Vec<Gray> {
    let mut out = Vec::with_capacity((rows * cols) as usize);
    for row in 0..rows {
        for col in 0..cols {
            if let Some(tile) = tile_grid(image, rows, cols, row, col, size) {
                out.push(tile);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::{BandDecision, Gray};

    /// An image of `size` square split into `cells` per side, the cell at even `x + y` dark.
    fn checker(size: u32, cells: u32) -> Gray {
        let step = size / cells;
        Gray {
            width: size,
            height: size,
            pixels: (0..size * size)
                .map(|i| {
                    let (x, y) = (i % size, i / size);
                    if (x / step + y / step).is_multiple_of(2) {
                        0
                    } else {
                        255
                    }
                })
                .collect(),
        }
    }

    #[test]
    fn a_tile_is_three_same_channels_in_zero_to_one() {
        let tile = Gray {
            width: 2,
            height: 2,
            pixels: vec![0, 255, 128, 64],
        };
        let input = tile_input(&tile, 2);
        assert_eq!(input.len(), 2 * 2 * 3);
        assert_eq!(&input[0..3], &[0.0, 0.0, 0.0]);
        assert_eq!(&input[3..6], &[1.0, 1.0, 1.0]);
        assert!((input[6] - 128.0 / 255.0).abs() < 1e-6);
    }

    #[test]
    fn a_grid_is_read_row_major_and_every_cell_once() {
        // Four solid cells, dark at the top left and alternating: the grid reads them in that order.
        let image = checker(8, 2);
        let tiles = grid_tiles(&image, 2, 2, 4);
        assert_eq!(tiles.len(), 4);
        let darks: Vec<bool> = tiles
            .iter()
            .map(|t| t.pixels.iter().all(|&v| v < 16))
            .collect();
        assert_eq!(darks, vec![true, false, false, true]);
    }

    #[test]
    fn the_band_policy_decides_a_round_and_reloads_before_guessing() {
        let config = VisionConfig::default();
        assert_eq!(
            round_decision(&[0.9, 0.1, 0.05], config),
            BandDecision::Answer(vec![true, false, false])
        );
        assert_eq!(
            round_decision(&[0.9, 0.5, 0.05], config),
            BandDecision::Reload
        );
        // Averaging variations can pull a tile back out of the band: 0.7 and 0.4 average to 0.55.
        assert_eq!(round_decision(&[0.9, 0.55], config), BandDecision::Reload);
        assert!((average_over_variations(&[vec![0.9], vec![0.4]], 0) - 0.65).abs() < 1e-9);
    }

    #[test]
    fn augmentation_carries_the_tile_and_its_flip_and_the_crops() {
        let tile = checker(4, 2);
        let variants = tta_tiles(&tile, 5);
        assert!(variants.len() >= 2);
        assert_eq!(variants[0].pixels, tile.pixels);
        assert_ne!(variants[1].pixels, tile.pixels);
    }
}
