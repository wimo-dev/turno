//! The local tile model on the Node boundary: one call scores a grid image with an installed ONNX
//! model and answers one score per tile.
//!
//! The read runs on a worker thread (`AsyncTask`), so a dozen tile inferences never hold the JS
//! thread; the arguments are checked on the JS thread first, before any file is opened. The model
//! is kept loaded between calls when the path and the policy are the same, and `readGridRelease`
//! drops it, so a file replaced on disk is read as it is now.
//!
//! Each rejection starts its message with the code, as `planMove` and the other exports here do:
//! `NATIVE_INPUT` for an argument, plane or grid the core refuses, `NATIVE_MODEL` for a file that
//! does not load, `NATIVE_RUN` for a failing inference, `NATIVE_PANIC` for a panic, and
//! `NATIVE_UNCERTAIN` for a round with a tile in the band. The last one is not a failure of the
//! reading: the scores are real and travel with it (the scores alone after the code), and the
//! caller asks the page for a fresh grid; nothing here reads a second grid.

use std::panic::AssertUnwindSafe;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, Error, Result, Task};
use napi_derive::napi;
use turno_captcha_core::image::Gray;
use turno_captcha_core::vision::{TileModel, VisionConfig};
use turno_captcha_core::vision_grid::{
    GridOutcome, MAX_CATEGORIES, MAX_PIXELS, MAX_TILES, read_grid,
};

/// What a failure is, as the code at the start of its message.
#[derive(Clone, Copy)]
enum Code {
    Input,
    Model,
    Run,
    Panic,
}

impl Code {
    fn name(self) -> &'static str {
        match self {
            Self::Input => "NATIVE_INPUT",
            Self::Model => "NATIVE_MODEL",
            Self::Run => "NATIVE_RUN",
            Self::Panic => "NATIVE_PANIC",
        }
    }
}

/// A failure of the read or of its arguments, or a round with a tile in the band.
#[derive(Debug)]
enum Failure {
    /// The read itself failed, under its code.
    Read(Code, String),
    /// At least one tile sat in the band: the round's scores, row-major.
    Uncertain(Vec<f64>),
}

impl Failure {
    fn input(message: impl Into<String>) -> Self {
        Self::Read(Code::Input, message.into())
    }

    fn into_error(self) -> Error {
        match self {
            Self::Read(code, message) => Error::from_reason(format!("{}: {message}", code.name())),
            Self::Uncertain(scores) => {
                let mut text = String::from(
                    "NATIVE_UNCERTAIN: at least one tile is in the band, ask the page for a fresh grid",
                );
                for score in scores {
                    text.push(' ');
                    text.push_str(&score.to_string());
                }
                Error::from_reason(text)
            }
        }
    }
}

/// The policy a call passes, rounded to what `VisionConfig` holds.
#[derive(Clone, PartialEq)]
struct Policy {
    categories: usize,
    band_low: f64,
    band_high: f64,
    threshold: f64,
    crop_tenths: u32,
}

impl Policy {
    fn to_config(&self) -> VisionConfig {
        VisionConfig {
            categories: self.categories,
            band_low: self.band_low,
            band_high: self.band_high,
            threshold: self.threshold,
            crop_tenths: self.crop_tenths,
        }
    }
}

struct Loaded {
    path: PathBuf,
    policy: Policy,
    model: TileModel,
}

fn cache() -> &'static Mutex<Option<Loaded>> {
    static CACHE: OnceLock<Mutex<Option<Loaded>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// The model at `path` with `policy`: the cached one when it is the same file and policy.
fn model(path: PathBuf, policy: &Policy) -> std::result::Result<TileModel, Failure> {
    let mut slot = cache()
        .lock()
        .map_err(|_| Failure::Read(Code::Panic, "the model cache was poisoned".to_string()))?;
    if let Some(loaded) = slot.as_ref()
        && loaded.path == path
        && loaded.policy == *policy
    {
        return Ok(loaded.model.handle());
    }
    let loaded = TileModel::from_path(&path, TILE_SIZE, policy.to_config())
        .map_err(|e| Failure::Read(Code::Model, e))?;
    let handle = loaded.handle();
    *slot = Some(Loaded {
        path,
        policy: policy.clone(),
        model: loaded,
    });
    Ok(handle)
}

/// One read of a grid: the scores per tile in row-major order, the flags when every tile is clear
/// of the band (none when the round is uncertain), and the side of the tile the model reads.
#[napi(object)]
pub struct GridReading {
    /// One score per tile, row-major: the probability the tile shows the category asked.
    pub scores: Vec<f64>,
    /// One yes or no per tile, from the band policy; empty when the round is uncertain.
    pub flags: Vec<bool>,
    /// Whether every tile was clear of the band.
    pub certain: bool,
    /// The side, in pixels, of the tile the model reads.
    pub tile_size: u32,
}

/// The gray plane a caller passes: `width`, `height` as two little-endian `u32`, then one byte
/// per pixel row-major, as `decodeGray` writes it. The product is taken in `u64`, so two large
/// sides cannot wrap into a length that looks right, and a plane over `MAX_PIXELS` is refused
/// before any pixel is copied.
fn gray_from(pixels: &[u8]) -> std::result::Result<Gray, Failure> {
    let header = pixels
        .get(0..8)
        .ok_or_else(|| Failure::input("the plane has no header"))?;
    let width = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let height = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    let len = u64::from(width) * u64::from(height);
    if width == 0 || height == 0 || len > MAX_PIXELS {
        return Err(Failure::input(format!(
            "a {width} by {height} plane is no image or over the {MAX_PIXELS} pixels a read takes"
        )));
    }
    if len != (pixels.len() - 8) as u64 {
        return Err(Failure::input(format!(
            "a {width} by {height} plane needs {len} pixels and holds {}",
            pixels.len() - 8
        )));
    }
    Ok(Gray {
        width,
        height,
        pixels: pixels[8..].to_vec(),
    })
}

/// The policy a caller passes, checked before any file is opened.
fn policy(
    categories: u32,
    band_low: f64,
    band_high: f64,
    threshold: f64,
    crop_tenths: u32,
) -> std::result::Result<Policy, Failure> {
    if categories == 0 || categories > MAX_CATEGORIES {
        return Err(Failure::input(format!(
            "categories is 1 to {MAX_CATEGORIES}, not {categories}"
        )));
    }
    let fraction = |v: f64, name: &str| {
        if v.is_finite() && (0.0..=1.0).contains(&v) {
            Ok(v)
        } else {
            Err(Failure::input(format!("{name} is a fraction 0 to 1")))
        }
    };
    let policy = Policy {
        categories: categories as usize,
        band_low: fraction(band_low, "bandLow")?,
        band_high: fraction(band_high, "bandHigh")?,
        threshold: fraction(threshold, "threshold")?,
        crop_tenths,
    };
    if policy.band_low >= policy.band_high {
        return Err(Failure::input("bandLow is under bandHigh"));
    }
    if !(1..=10).contains(&crop_tenths) {
        return Err(Failure::input("cropTenths is 1 to 10"));
    }
    Ok(policy)
}

/// What a call asked for, checked on the JS thread, then read on a worker thread.
struct Read {
    model_path: PathBuf,
    image: Gray,
    rows: u32,
    cols: u32,
    category: usize,
    policy: Policy,
}

impl Task for Read {
    type Output = (GridOutcome, usize);
    type JsValue = GridReading;

    fn compute(&mut self) -> Result<Self::Output> {
        std::panic::catch_unwind(AssertUnwindSafe(|| {
            let model = model(self.model_path.clone(), &self.policy)?;
            let outcome = read_grid(
                &model,
                &self.image,
                self.rows,
                self.cols,
                self.category,
                self.policy.to_config(),
            )
            .map_err(|e| Failure::Read(Code::Run, e))?;
            Ok((outcome, model.tile_size()))
        }))
        .unwrap_or_else(|_| {
            Err(Failure::Read(
                Code::Panic,
                "the grid read panicked".to_string(),
            ))
        })
        .map_err(Failure::into_error)
    }

    fn resolve(&mut self, _env: Env, (outcome, tile_size): Self::Output) -> Result<Self::JsValue> {
        let tile_size = tile_size as u32;
        match outcome {
            GridOutcome::Answered { scores, flags } => Ok(GridReading {
                scores,
                flags,
                certain: true,
                tile_size,
            }),
            GridOutcome::Uncertain { scores } => Err(Failure::Uncertain(scores).into_error()),
        }
    }
}

/// Scores a grid image with the model at `modelPath`: `rows * cols` cells, each cut to the
/// model's own tile size and read once, the category asked kept, and the band read across the
/// round. Resolves to `{ scores, flags, certain: true, tileSize }`; rejects with
/// `NATIVE_UNCERTAIN: ...` and the scores when a tile is in the band, and with `NATIVE_INPUT`,
/// `NATIVE_MODEL`, `NATIVE_RUN` or `NATIVE_PANIC` for a failure.
#[allow(clippy::too_many_arguments)]
#[napi(js_name = "readGrid")]
pub fn read_grid_native(
    model_path: String,
    plane: Buffer,
    rows: u32,
    cols: u32,
    category: u32,
    band_low: f64,
    band_high: f64,
    threshold: f64,
    categories: u32,
    crop_tenths: u32,
) -> Result<AsyncTask<Read>> {
    let checked = (|| {
        let policy = policy(categories, band_low, band_high, threshold, crop_tenths)?;
        if rows == 0 || cols == 0 || u64::from(rows) * u64::from(cols) > u64::from(MAX_TILES) {
            return Err(Failure::input(format!(
                "a grid is 1 to {MAX_TILES} tiles, not {rows} by {cols}"
            )));
        }
        let image = gray_from(&plane)?;
        if category as usize >= policy.categories {
            return Err(Failure::input(format!(
                "category {category} is past the model's {categories}"
            )));
        }
        Ok(Read {
            model_path: PathBuf::from(model_path),
            image,
            rows,
            cols,
            category: category as usize,
            policy,
        })
    })();
    match checked {
        Ok(task) => Ok(AsyncTask::new(task)),
        Err(e) => Err(e.into_error()),
    }
}

/// Drops the loaded model: the next read loads the file again.
#[napi(js_name = "readGridRelease")]
pub fn read_grid_release() {
    if let Ok(mut slot) = cache().lock() {
        *slot = None;
    }
}
