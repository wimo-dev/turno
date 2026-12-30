//! The tile model on a real ONNX graph: a test-only model whose output the test can predict
//! (`fixtures/tile_test.onnx`, made with ONNX's own helper, no training). It reads a grid the way
//! the reCAPTCHA grid is read: channels averaged, then a scale and shift per category.

#![cfg(feature = "vision")]

use turno_captcha_core::image::{BandDecision, Gray};
use turno_captcha_core::vision::{TileModel, VisionConfig, grid_tiles};

fn model(categories: usize) -> TileModel {
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tile_test.onnx");
    TileModel::from_path(
        &path,
        32,
        VisionConfig {
            categories,
            ..VisionConfig::default()
        },
    )
    .expect("the test model loads")
}

/// A 64 by 64 image of four 32 by 32 cells, each a solid grey: 0, 64, 128 and 192.
fn four_greys() -> Gray {
    let mut pixels = Vec::with_capacity(64 * 64);
    for y in 0..64u32 {
        for x in 0..64u32 {
            let cell = (y / 32) * 2 + x / 32;
            pixels.push((cell * 64) as u8);
        }
    }
    Gray {
        width: 64,
        height: 64,
        pixels,
    }
}

#[test]
fn a_tile_reads_back_the_graphs_own_answer() {
    let model = model(3);
    // A solid mid grey: each channel is the same value, so the output is scale * v + bias.
    let tile = Gray {
        width: 32,
        height: 32,
        pixels: vec![128; 32 * 32],
    };
    let probs = model.probabilities(&tile).expect("the model runs");
    let v = 128.0 / 255.0;
    assert!(
        (probs[0] - v).abs() < 1e-5,
        "channel 0 is the mean: {probs:?}"
    );
    assert!(
        (probs[1] - v * 0.5).abs() < 1e-5,
        "channel 1 is halved: {probs:?}"
    );
    assert!(
        (probs[2] - v * 0.25).abs() < 1e-5,
        "channel 2 is a quarter: {probs:?}"
    );
}

#[test]
fn a_grid_is_read_tile_by_tile_and_the_policy_decides() {
    let model = model(3);
    let round = model
        .read_grid(&four_greys(), 2, 2, 2)
        .expect("a 2 by 2 grid reads");
    assert_eq!(round.probabilities.len(), 4);
    // Every tile's third category is the bias the graph adds: 0.25, below the band and the threshold.
    assert_eq!(round.decision, BandDecision::Answer(vec![false; 4]));
    // The same grid asked for the first category: dark and bright cells, none in the band.
    let first = model.read_grid(&four_greys(), 2, 2, 0).expect("reads");
    // The first two cells fall inside the band (0.5 at 128, and 0.35 at 64 is its edge): a reload,
    // not a guess.
    assert_eq!(first.decision, BandDecision::Reload);
    // The last cell alone reads clear and bright: 192 is over the band on the first category.
    let last = grid_tiles(&four_greys(), 2, 2, 32)
        .pop()
        .expect("the last cell");
    let answered = model.augmented(&last).expect("reads");
    assert!((answered[0] - 192.0 / 255.0).abs() < 1e-5, "{answered:?}");
    assert!(answered[0] > 0.65, "clear on the bright side");
}

#[test]
fn a_tile_that_does_not_fit_the_model_is_an_error_not_a_guess() {
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tile_test.onnx");
    let model = TileModel::from_path(
        &path,
        32,
        VisionConfig {
            categories: 3,
            ..VisionConfig::default()
        },
    )
    .expect("the test model loads");
    // The model was pinned to 32 square at load; a tile of another size is refused by the caller's
    // own shape check, and an answer of another length is refused rather than read.
    let tile = Gray {
        width: 16,
        height: 16,
        pixels: vec![128; 256],
    };
    assert!(
        model.probabilities(&tile).is_err(),
        "a 16 by 16 tile is refused"
    );
    let too_many = TileModel::from_path(
        &path,
        32,
        VisionConfig {
            categories: 17,
            ..VisionConfig::default()
        },
    )
    .expect("loads");
    let square = Gray {
        width: 32,
        height: 32,
        pixels: vec![128; 32 * 32],
    };
    assert!(
        too_many.probabilities(&square).is_err(),
        "three values are not seventeen categories"
    );
}

#[test]
fn the_tiles_are_the_cells_in_order() {
    let tiles = grid_tiles(&four_greys(), 2, 2, 32);
    assert_eq!(tiles.len(), 4);
    let means: Vec<u8> = tiles
        .iter()
        .map(|t| (t.pixels.iter().map(|&v| u32::from(v)).sum::<u32>() / 1024) as u8)
        .collect();
    assert_eq!(means, vec![0, 64, 128, 192]);
}
