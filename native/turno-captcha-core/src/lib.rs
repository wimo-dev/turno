//! The pure half of turno's captcha and stealth stack: every decision a solver makes that needs
//! no browser, no clock and no file. The TypeScript twins live in
//! `packages/browser/src/captcha-core/` and the oracle in `test/native-plan.test.ts` runs both on
//! the same seeds; a function becomes the default only when the two agree.
//!
//! Floating point: `ln`, `exp` and `cos` come from the `libm` crate, not the platform's libm, so
//! every platform draws the same numbers. The pointer's physics is ported line by line from
//! `humanize.ts` and is held to a millionth of a pixel; the drag, the hold and the path are new,
//! and they snap coordinates so the two sides compare exactly.
//!
//! Modules, each with its twin in `captcha-core/`: `detect` (which widget a page holds, one pass
//! over its HTML), `geometry` (the anchor table, the click gates, viewport to screen), `signals`
//! (the verdict a captcha's own traffic carries, and the cookies it sets) and `plan` (where the
//! pointer goes and when). Nothing here does I/O, looks at a clock or holds a page.

#![forbid(unsafe_code)]

pub mod detect;
pub mod geometry;
pub mod image;
pub mod plan;
pub mod rng;
pub mod signals;
pub mod token;
#[cfg(feature = "vision")]
pub mod vision;
#[cfg(feature = "vision")]
pub mod vision_grid;

pub use plan::{
    DragOptions, HoldOptions, Level, PlanRow, Point, Rect, plan_along, plan_drag, plan_hold,
};
pub use rng::{Persona, Rng};
