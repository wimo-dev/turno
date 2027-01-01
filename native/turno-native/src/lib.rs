//! The captcha planners of `turno-captcha-core`, on the Node boundary.
//!
//! One call is one whole plan, never a step: crossing the boundary costs about a hundred
//! nanoseconds, so a batched call is what keeps it out of the cadence. Rows go out as a
//! `Float64Array` of `x, y, waitMs, buttons`, and every call returns the random state after the
//! plan, so a run that mixes this addon with the TypeScript twin stays on one sequence.
//!
//! Every export is wrapped in `catch_unwind`: a panic becomes an error with the code
//! `NATIVE_PANIC`, which the facade turns into the TS twin for the rest of the process.

use napi::{
    Error, Result,
    bindgen_prelude::{Buffer, Float64Array, Utf16String},
};
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};
use turno_captcha_core::plan::{self, DragOptions, HoldOptions, Level, Point, Rect};
use turno_captcha_core::rng::{Persona, Rng};

fn guarded<T>(run: impl FnOnce() -> T) -> Result<T> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|_| Error::from_reason("NATIVE_PANIC"))
}

fn level(name: &str) -> Result<Level> {
    match name {
        "light" => Ok(Level::Light),
        "full" => Ok(Level::Full),
        _ => Err(Error::from_reason("NATIVE_INPUT")),
    }
}

/// A plan and the random state after it. Rows are `x, y, waitMs, buttons`.
#[napi(object)]
pub struct PackedPlan {
    /// The random state after the plan. A number, not a `u32`: napi reads a `u32` back through a
    /// `u32`, which JavaScript passes as a signed 32-bit integer, so the upper half would flip
    /// negative. The twin's state is a double, and this one is too.
    pub seed: f64,
    pub rows: Float64Array,
    /// The contract this build speaks; the oracle refuses a build whose value is not the one it
    /// was written against.
    pub abi: u32,
}

fn packed(seed: u32, rows: Vec<plan::PlanRow>) -> PackedPlan {
    let mut out = Vec::with_capacity(rows.len() * 4);
    for row in rows {
        out.extend_from_slice(&row);
    }
    PackedPlan {
        seed: f64::from(seed),
        rows: out.into(),
        abi: 1,
    }
}

// The number of typed arguments is the JS signature; an options object would add a parse per
// call and the plans are the hot path.
#[allow(clippy::too_many_arguments)]
#[napi(js_name = "planMove")]
pub fn plan_move(
    seed: u32,
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    target_width: f64,
    level_name: String,
    persona_seed: u32,
) -> Result<PackedPlan> {
    let level = level(&level_name)?;
    guarded(|| {
        let mut rng = Rng::new(seed);
        let persona = turno_captcha_core::rng::persona_for(persona_seed);
        let from = Point {
            x: from_x,
            y: from_y,
        };
        let to = Point { x: to_x, y: to_y };
        let rows = plan::plan_move(from, to, target_width, level, &mut rng, persona);
        packed(rng.state(), rows)
    })
}

/// One CSS px in 256 steps: the `u16` subpixel of the input, so 256 x 256 px is the screen.
const SUBPIXEL: f64 = 256.0;

/// What the drag, the hold and the path return: every coordinate snapped to the 256th of a px
/// the input draws, to the same place as their twin, so the oracle compares them exactly. The
/// pointer's own physics, which reads a curve V8 computes, holds to a millionth.
fn quantized(rows: Vec<plan::PlanRow>) -> Vec<plan::PlanRow> {
    rows.into_iter()
        .map(|[x, y, wait, buttons]| {
            let q = |v: f64| (v * SUBPIXEL).round() / SUBPIXEL;
            [q(x), q(y), wait, buttons]
        })
        .collect()
}

/// A drag from one point to another: `overshoot` px past the answer, then a settle back onto it,
/// or a release where it stops (`release_at_overshoot`, DataDome's drop).
#[allow(clippy::too_many_arguments)]
#[napi(js_name = "planDrag")]
pub fn plan_drag(
    seed: u32,
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    overshoot: f64,
    release_at_overshoot: bool,
    level_name: String,
    persona_seed: u32,
) -> Result<PackedPlan> {
    let level = level(&level_name)?;
    guarded(|| {
        let mut rng = Rng::new(seed);
        let persona = turno_captcha_core::rng::persona_for(persona_seed);
        let opts = DragOptions {
            overshoot,
            release_at_overshoot,
        };
        let from = Point {
            x: from_x,
            y: from_y,
        };
        let to = Point { x: to_x, y: to_y };
        let rows = quantized(plan::plan_drag(from, to, opts, level, &mut rng, persona));
        packed(rng.state(), rows)
    })
}

/// A press and hold inside a box until `hold_ms` has passed, capped in the core.
#[napi(js_name = "planHold")]
pub fn plan_hold(
    seed: u32,
    rect: Float64Array,
    hold_ms: f64,
    wander: f64,
    wander_ms: f64,
) -> Result<PackedPlan> {
    if rect.len() != 4 {
        return Err(Error::from_reason("NATIVE_INPUT"));
    }
    guarded(|| {
        let mut rng = Rng::new(seed);
        let opts = HoldOptions { wander, wander_ms };
        let box_: Rect = [rect[0], rect[1], rect[2], rect[3]];
        let rows = quantized(plan::plan_hold(box_, hold_ms, opts, &mut rng));
        packed(rng.state(), rows)
    })
}

/// A drag along a polyline, as `x, y` pairs.
#[napi(js_name = "planAlong")]
pub fn plan_along(
    seed: u32,
    points: Float64Array,
    level_name: String,
    persona_seed: u32,
) -> Result<PackedPlan> {
    let level = level(&level_name)?;
    if !points.len().is_multiple_of(2) || points.len() / 2 > plan::MAX_STEPS {
        return Err(Error::from_reason("NATIVE_INPUT"));
    }
    guarded(|| {
        let mut rng = Rng::new(seed);
        let persona = turno_captcha_core::rng::persona_for(persona_seed);
        let path: Vec<Point> = points
            .as_chunks::<2>()
            .0
            .iter()
            .map(|p| Point { x: p[0], y: p[1] })
            .collect();
        let rows = quantized(plan::plan_along(&path, level, &mut rng, persona));
        packed(rng.state(), rows)
    })
}

/// The kit: 0 turnstile, 1 recaptcha, 2 hcaptcha, 3 friendlycaptcha, 4 geetest, 5 datadome,
/// 6 perimeterx; -1 none. The same order as `KINDS` in `captcha-core/detect.ts`.
const KINDS: [&str; 7] = [
    "turnstile",
    "recaptcha",
    "hcaptcha",
    "friendlycaptcha",
    "geetest",
    "datadome",
    "perimeterx",
];

/// The widget a page holds, from its HTML, or -1 for none.
#[napi(js_name = "scanHtml")]
pub fn scan_html(html: Utf16String) -> i32 {
    match turno_captcha_core::detect::scan_html(&html) {
        Some(kind) => KINDS
            .iter()
            .position(|k| *k == kind.name())
            .map_or(-1, |at| at as i32),
        None => -1,
    }
}

fn kind_of(at: i32) -> Option<u8> {
    if (0..7).contains(&at) {
        Some(at as u8)
    } else {
        None
    }
}

/// Whether a box of this kind may be clicked; a kind the table does not know is an error.
#[napi(js_name = "sizeGate")]
pub fn size_gate(kind: i32, rect: Float64Array) -> bool {
    let r: Rect = [rect[0], rect[1], rect[2], rect[3]];
    kind_of(kind).is_some_and(|k| turno_captcha_core::geometry::size_gate(k, r) == Some(true))
}

/// Whether a reCAPTCHA box is the badge in the bottom right corner.
#[napi(js_name = "isBadge")]
pub fn is_badge(rect: Float64Array, viewport_x: f64, viewport_y: f64) -> bool {
    let r: Rect = [rect[0], rect[1], rect[2], rect[3]];
    turno_captcha_core::geometry::is_badge(r, [viewport_x, viewport_y])
}

/// The point to click inside an anchor box, `[x, y]`, or `null` when the box fails its gate.
#[napi(js_name = "anchorPoint")]
pub fn anchor_point(kind: i32, rect: Float64Array) -> Option<Float64Array> {
    let r: Rect = [rect[0], rect[1], rect[2], rect[3]];
    kind_of(kind)
        .and_then(|k| turno_captcha_core::geometry::anchor_point(k, r))
        .map(|p| vec![p[0], p[1]].into())
}

/// The screen point for a viewport point: `fit` is the fourteen numbers of `WindowFit` (window
/// x, y, w, h; inner w, h; offset x, y; visual scale; zoom; dpr; os scale; bottom chrome), `points`
/// are x, y pairs.
#[napi(js_name = "toScreen")]
pub fn to_screen(fit: Float64Array, points: Float64Array) -> Result<Float64Array> {
    if fit.len() != 13 || !points.len().is_multiple_of(2) {
        return Err(Error::from_reason("NATIVE_INPUT"));
    }
    let f = turno_captcha_core::geometry::WindowFit {
        window: [fit[0], fit[1], fit[2], fit[3]],
        inner: [fit[4], fit[5]],
        visual_offset: [fit[6], fit[7]],
        visual_scale: fit[8],
        zoom: fit[9],
        device_pixel_ratio: fit[10],
        os_scale: fit[11],
        bottom_chrome: fit[12],
    };
    let mut out = Vec::with_capacity(points.len());
    for pair in points.as_chunks::<2>().0 {
        let p = turno_captcha_core::geometry::to_screen(&f, [pair[0], pair[1]]);
        out.extend_from_slice(&p);
    }
    Ok(out.into())
}

/// The fitted screen offset, `[x, y]`, or `null` without a whole observation row.
#[napi(js_name = "fitTransform")]
pub fn fit_transform(fit: Float64Array, observations: Float64Array) -> Option<Float64Array> {
    if fit.len() != 13 {
        return None;
    }
    let f = turno_captcha_core::geometry::WindowFit {
        window: [fit[0], fit[1], fit[2], fit[3]],
        inner: [fit[4], fit[5]],
        visual_offset: [fit[6], fit[7]],
        visual_scale: fit[8],
        zoom: fit[9],
        device_pixel_ratio: fit[10],
        os_scale: fit[11],
        bottom_chrome: fit[12],
    };
    turno_captcha_core::geometry::fit_transform(&observations, &f).map(|o| vec![o[0], o[1]].into())
}

/// The verdict as the twin's `verdictText` prints it: a short status line, never a token.
#[napi(js_name = "parseRecaptcha")]
pub fn parse_recaptcha(body: Buffer) -> String {
    turno_captcha_core::signals::parse_recaptcha(&body).to_string()
}

/// GeeTest's answer, the same short status line.
#[napi(js_name = "parseGeetest")]
pub fn parse_geetest(body: Buffer) -> String {
    turno_captcha_core::signals::parse_geetest(&body).to_string()
}

/// The cookie names one `set-cookie` header sets, comma-joined.
#[napi(js_name = "setCookieNames")]
pub fn set_cookie_names(header: String) -> String {
    turno_captcha_core::signals::set_cookie_names(&header).join(",")
}

/// Whether any of these `set-cookie` headers carries Cloudflare's clearance cookie.
#[napi(js_name = "hasClearance")]
pub fn has_clearance(headers: Vec<String>) -> bool {
    turno_captcha_core::signals::has_clearance(&headers)
}

/// The pauses around a click, in ms: after arriving and while the button is down.
#[napi(js_name = "clickTiming")]
pub fn click_timing(seed: u32, level_name: String) -> Result<Float64Array> {
    let level = level(&level_name)?;
    guarded(|| {
        let mut rng = Rng::new(seed);
        let (before, press) = plan::click_timing(level, &mut rng);
        vec![before, press].into()
    })
}

/// The wait before each character of `text`, in ms.
#[napi(js_name = "keyDelays")]
pub fn key_delays(
    seed: u32,
    text: Utf16String,
    level_name: String,
    persona_seed: u32,
    pace: f64,
) -> Result<Float64Array> {
    let level = level(&level_name)?;
    guarded(|| {
        let mut rng = Rng::new(seed);
        let persona = turno_captcha_core::rng::persona_for(persona_seed);
        plan::key_delays(&text, level, &mut rng, persona, pace).into()
    })
}

/// How long a key stays down, in ms.
#[napi(js_name = "keyHold")]
pub fn key_hold(seed: u32, level_name: String) -> Result<f64> {
    let level = level(&level_name)?;
    guarded(|| {
        let mut rng = Rng::new(seed);
        plan::key_hold(level, &mut rng)
    })
}

/// How long a person looks at a page they act on for the first time, in ms.
#[napi(js_name = "readingPause")]
pub fn reading_pause(seed: u32) -> f64 {
    let mut rng = Rng::new(seed);
    plan::reading_pause(&mut rng)
}

/// The parts a reCAPTCHA solution fills, as `name\u{1f}value` pairs: `recaptcha-token` and `rresp`.
#[napi(js_name = "recaptchaParts")]
pub fn recaptcha_parts(token: String, rresp: String) -> Vec<String> {
    turno_captcha_core::token::recaptcha_parts(&token, &rresp)
        .into_iter()
        .map(|f| format!("{}\u{001f}{}", f.name, f.value))
        .collect()
}

/// The parts a Turnstile solution fills, in the same form: the response, and the sitekey and
/// action when the solution carries them.
#[napi(js_name = "turnstileParts")]
pub fn turnstile_parts(
    token: String,
    sitekey: Option<String>,
    action: Option<String>,
) -> Vec<String> {
    turno_captcha_core::token::turnstile_parts(&token, sitekey.as_deref(), action.as_deref())
        .into_iter()
        .map(|f| format!("{}\u{001f}{}", f.name, f.value))
        .collect()
}

/// The x a GeeTest slide's piece has to reach, by Captain's outline scan: the piece's left column
/// against every background column, in the runs of columns under the tolerance, the first run clear
/// of `left` and of the next run by more than a tenth of the piece's width; `null` for no clear run.
/// The score (`bestX`) decides when this one has no answer.
#[napi(js_name = "outlineAnswer")]
pub fn outline_answer(bg: Buffer, piece: Buffer, piece_top: u32, left: u32) -> Option<u32> {
    let (Ok(bg), Ok(piece)) = (
        turno_captcha_core::image::decode(&bg),
        turno_captcha_core::image::decode(&piece),
    ) else {
        return None;
    };
    let runs = turno_captcha_core::image::column_runs(
        &bg,
        &piece,
        piece_top,
        turno_captcha_core::image::CONTOUR_TOLERANCE,
    );
    // The run has to start clear of where the piece starts, or it is the piece itself.
    let skip = left.max(piece.width / 4);
    turno_captcha_core::image::contour_answer(&runs, piece.width, skip)
}

/// A puzzle's image as the grayscale plane the scorer reads: `width`, `height`, then one byte per/// A puzzle's image as the grayscale plane the scorer reads: `width`, `height`, then one byte per
/// pixel row after row; `null` for a body that is not a PNG, a JPEG or a WebP, or is too large.
#[napi(js_name = "decodeGray")]
pub fn decode_gray(body: Buffer) -> Option<Buffer> {
    let gray = turno_captcha_core::image::decode(&body).ok()?;
    let mut out = Vec::with_capacity(8 + gray.pixels.len());
    out.extend_from_slice(&gray.width.to_le_bytes());
    out.extend_from_slice(&gray.height.to_le_bytes());
    out.extend_from_slice(&gray.pixels);
    Some(out.into())
}

/// The CSS px a slider's drag covers: best minus start, scaled; `null` when there is no drag./// The CSS px a slider's drag covers: best minus start, scaled; `null` when there is no drag.
#[napi(js_name = "slideAnswer")]
pub fn slide_answer(best_x_px: u32, start_x_px: u32, css_per_px: f64) -> Option<f64> {
    turno_captcha_core::image::slide_answer(best_x_px, start_x_px, css_per_px)
}

/// The persona of a seed, as the twin draws it: speed (three decimals), key pace and bend.
#[napi(js_name = "personaFor")]
pub fn persona_for(seed: u32) -> Persona {
    turno_captcha_core::rng::persona_for(seed)
}

/// The contract this file was built against. A build tool that keeps older object files across
/// a change of `PackedPlan` keeps the older reader; this value moves when the struct does, and
/// the oracle refuses a build whose value is not the one it was written against.
#[napi(js_name = "abiFingerprint")]
pub fn abi_fingerprint() -> u32 {
    2
}
