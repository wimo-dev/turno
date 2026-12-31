//! The grid read without a model file: fake classifiers answer from the tile image, so the cuts,
//! the tile size, the band and the category kept are all exercised on their own. The real graph
//! is covered by `tests/vision.rs`.
//!
//! Two tests are built to catch a read that augments twice or that fixes its own tile size:
//! `read_reads_the_model_tile_size` uses a 32 sized model on a 64 sized grid, and
//! `one_call_per_tile_and_no_other_augmentation` counts the calls and checks that every one of
//! them got a different tile, never a distorted variation of one.

#![cfg(feature = "vision")]

use std::cell::{Cell, RefCell};
use std::path::Path;

use turno_captcha_core::image::Gray;
use turno_captcha_core::vision::{TileModel, VisionConfig, round_decision};
use turno_captcha_core::vision_grid::{GridOutcome, TileClassifier, check_image, read_grid};

fn categories(n: usize) -> VisionConfig {
    VisionConfig {
        categories: n,
        ..VisionConfig::default()
    }
}

fn close(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-6, "{a} is not {b}");
}

/// The same plane as a fixture: `width`, `height` as two little-endian `u32`, then the pixels, as
/// the addon's plane argument.
fn plane(gray: &Gray) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + gray.pixels.len());
    out.extend_from_slice(&gray.width.to_le_bytes());
    out.extend_from_slice(&gray.height.to_le_bytes());
    out.extend_from_slice(&gray.pixels);
    out
}

/// A structured test image: `rows` by `cols` cells, each a different ramp, so no two tiles look
/// alike and a read that cuts the wrong size or only part of the grid gives different numbers.
/// The cell at `r, c` has value `(c * 37 + r * 11 + x * Y + y * X) % 256` inside it.
fn ramps(rows: u32, cols: u32, cell: u32) -> Gray {
    let (w, h) = (cols * cell, rows * cell);
    let mut pixels = Vec::with_capacity((w * h) as usize);
    for y in 0..h {
        for x in 0..w {
            let (r, c) = (y / cell, x / cell);
            pixels.push(((c * 37 + r * 11 + x * h + y * w) % 256) as u8);
        }
    }
    Gray {
        width: w,
        height: h,
        pixels,
    }
}

/// Answers the mean of the tile and, one tenth lower, a second category.
struct MeanOf(usize);

impl TileClassifier for MeanOf {
    fn tile_size(&self) -> usize {
        self.0
    }

    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        let mean = tile.pixels.iter().map(|&v| f64::from(v)).sum::<f64>()
            / (tile.pixels.len().max(1) as f64);
        Ok(vec![mean / 255.0, (mean / 255.0 - 0.1).max(0.0)])
    }
}

/// The same mean, with the category picked by the tile's first pixel, so a test can read which
/// tile arrived where.
struct FirstPixel(usize);

impl TileClassifier for FirstPixel {
    fn tile_size(&self) -> usize {
        self.0
    }

    fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String> {
        Ok(vec![f64::from(tile.pixels[0]) / 255.0])
    }
}

fn answered(outcome: GridOutcome) -> (Vec<f64>, Vec<bool>) {
    match outcome {
        GridOutcome::Answered { scores, flags } => (scores, flags),
        GridOutcome::Uncertain { scores } => panic!("a round in the band: {scores:?}"),
    }
}

#[test]
fn read_reads_the_model_tile_size() {
    // The test graph reads 32 square tiles; the grid is made of 64 square cells. A read that fixed
    // its own size (224, or the cell size) cuts the image into other cells and the graph cannot be
    // fed, while a read that asks the model for its size gets the four cells the grid holds.
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tile_test.onnx");
    let model = TileModel::from_path(&path, 32, categories(3)).expect("the test model loads");
    assert_eq!(model.tile_size(), 32);
    assert_eq!(TileClassifier::tile_size(&model), 32);
    // A 128 by 128 image of 64 sized cells is a 2 by 2 grid of 64 sized cells: too big for the
    // model, refused by name rather than answered.
    let big = ramps(2, 2, 64);
    let err = read_grid(&model, &big, 2, 2, 2, categories(3)).unwrap_err();
    assert!(err.contains("32 x 32"), "{err}");
    // The same grid at the model's own 32 sized cells reads every tile, structured ramps included.
    let grid = ramps(2, 2, 32);
    let outcome = read_grid(&model, &grid, 2, 2, 2, categories(3)).unwrap();
    let scores = outcome.scores().to_vec();
    if let GridOutcome::Answered { flags, .. } = &outcome {
        assert_eq!(flags, &vec![false; 4], "{scores:?}");
    }
    let tiles = turno_captcha_core::vision::grid_tiles(&grid, 2, 2, 32);
    for (tile, score) in tiles.iter().zip(&scores) {
        close(*score, model.augmented(tile).unwrap()[2]);
    }
    assert!(
        scores.windows(2).all(|w| w[0] != w[1]),
        "four different ramps: {scores:?}"
    );
}

#[test]
fn one_call_per_tile_and_no_other_augmentation() {
    // Counts the calls and keeps the first pixel of every tile it was handed: with TTA only in the
    // classifier, a 2 by 2 grid is four calls, and every call gets one of the grid's own cells
    // (first pixels 0, 37, 11 and 48 on the ramps), never a flip or a crop of one.
    struct Counted {
        size: usize,
        calls: Cell<u32>,
        seen: RefCell<Vec<u8>>,
    }
    impl TileClassifier for Counted {
        fn tile_size(&self) -> usize {
            self.size
        }
        fn classify(&self, tile: &Gray) -> Result<Vec<f64>, String> {
            self.calls.set(self.calls.get() + 1);
            self.seen.borrow_mut().push(tile.pixels[0]);
            Ok(vec![0.1])
        }
    }
    let grid = ramps(2, 2, 16);
    let counted = Counted {
        size: 16,
        calls: Cell::new(0),
        seen: RefCell::new(Vec::new()),
    };
    let (scores, flags) = answered(read_grid(&counted, &grid, 2, 2, 0, categories(1)).unwrap());
    assert_eq!(counted.calls.get(), 4, "one call per tile");
    assert_eq!(*counted.seen.borrow(), vec![0, 37, 11, 48]);
    assert_eq!(scores, vec![0.1; 4]);
    assert_eq!(flags, vec![false; 4]);
}

#[test]
fn the_tiles_are_read_row_major_with_the_category_asked() {
    // A classifier whose answer is the tile's first pixel says which cell arrived in which place.
    let grid = ramps(2, 3, 8);
    let outcome = read_grid(&FirstPixel(8), &grid, 2, 3, 0, categories(1)).unwrap();
    let scores: Vec<f64> = outcome.scores().to_vec();
    let firsts: Vec<u8> = scores.iter().map(|s| (s * 255.0).round() as u8).collect();
    // Cell `r, c` starts at value `c * 37 + r * 11`.
    assert_eq!(firsts, vec![0, 37, 74, 11, 48, 85]);
}

#[test]
fn a_round_in_the_band_is_uncertain_and_keeps_its_scores() {
    // The 48 cell reads 48/255 = 0.188 and the 85 cell 0.333; a band from 0.30 to 0.35 holds only
    // the second, so the round is uncertain.
    let grid = ramps(2, 3, 8);
    let wide = VisionConfig {
        band_low: 0.30,
        band_high: 0.35,
        ..categories(1)
    };
    let outcome = read_grid(&FirstPixel(8), &grid, 2, 3, 0, wide).unwrap();
    match outcome {
        GridOutcome::Uncertain { scores } => {
            assert_eq!(scores.len(), 6);
            assert!(round_decision(&scores, wide) == turno_captcha_core::image::BandDecision::Reload);
        }
        GridOutcome::Answered { scores, .. } => panic!("not in the band: {scores:?}"),
    }
    // The same grid clear of the band answers, one flag per tile.
    let clear = VisionConfig {
        band_low: 0.40,
        band_high: 0.45,
        threshold: 0.25,
        ..categories(1)
    };
    let (_, flags) = answered(read_grid(&FirstPixel(8), &grid, 2, 3, 0, clear).unwrap());
    assert_eq!(flags, vec![false, true, true, false, true, true]);
}

#[test]
fn a_failing_classifier_fails_the_read_and_a_wrong_count_is_named() {
    struct Fails;
    impl TileClassifier for Fails {
        fn tile_size(&self) -> usize {
            8
        }
        fn classify(&self, _tile: &Gray) -> Result<Vec<f64>, String> {
            Err("the model did not run".to_string())
        }
    }
    let grid = ramps(2, 2, 8);
    let err = read_grid(&Fails, &grid, 2, 2, 0, categories(1)).unwrap_err();
    assert!(err.contains("did not run"), "{err}");
    let err = read_grid(&MeanOf(8), &grid, 2, 2, 0, categories(3)).unwrap_err();
    assert!(err.contains("expects 3"), "{err}");
    // The grid checks come first: no classifier is asked for a grid it cannot read.
    assert!(read_grid(&Fails, &grid, 0, 2, 0, categories(1)).is_err());
    assert!(read_grid(&Fails, &grid, 2, 2, 1, categories(1)).is_err());
    assert!(read_grid(&Fails, &grid, 3, 3, 0, categories(1)).is_err());
    assert!(read_grid(&Fails, &grid, 9, 8, 0, categories(1)).is_err());
}

#[test]
fn a_tile_model_augments_once_per_call() {
    // The model's classifier is the one place a tile is augmented: its answer for a tile is
    // exactly `augmented`, the average over the upright tile, its flip and the two crops.
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tile_test.onnx");
    let model = TileModel::from_path(&path, 32, categories(3)).expect("the test model loads");
    let tile = turno_captcha_core::vision::grid_tiles(&ramps(2, 2, 32), 2, 2, 32)
        .pop()
        .expect("a tile");
    let via_trait = TileClassifier::classify(&model, &tile).unwrap();
    let direct = model.augmented(&tile).unwrap();
    assert_eq!(via_trait, direct);
    let variants = turno_captcha_core::vision::tta_tiles(&tile, 5);
    let mut sums = vec![0.0; 3];
    for variant in &variants {
        for (sum, p) in sums.iter_mut().zip(model.probabilities(variant).unwrap()) {
            *sum += p;
        }
    }
    for (a, b) in via_trait.iter().zip(&sums) {
        close(*a, b / variants.len() as f64);
    }
}

#[test]
fn the_plane_helper_is_the_addon_layout() {
    let grid = ramps(1, 1, 4);
    let bytes = plane(&grid);
    assert_eq!(bytes.len(), 8 + 16);
    assert_eq!(&bytes[0..4], &4u32.to_le_bytes());
    assert_eq!(&bytes[4..8], &4u32.to_le_bytes());
    let empty = Gray {
        width: 0,
        height: 0,
        pixels: Vec::new(),
    };
    assert!(check_image(&empty, 1, 1).is_err());
}
