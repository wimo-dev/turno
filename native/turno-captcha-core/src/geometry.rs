//! Where a widget's box is, whether a box may be clicked at all, and where a viewport point
//! lands on the screen.
//!
//! The anchor table is the one SeleniumBase, Captain and turno's own finder use, as data: each
//! widget's frame or element first, and a fallback offset from its top left for the inner element
//! that did not resolve. The gates are turno's: a Turnstile box under 150 by 40 is the
//! interaction-only widget and is never clicked (SeleniumBase issue #4567), and the badge rule
//! refuses reCAPTCHA's fixed badge in the bottom right corner. The screen transform is the one the
//! OS path needs and SeleniumBase approximates: viewport CSS px to screen points, with the browser
//! zoom, the pinch zoom, the window's borders and any chrome below the page.
//!
//! The twin is `packages/browser/src/captcha-core/geometry.ts`; the widgets are named by the kind
//! index of the scan (0 turnstile, 1 recaptcha, 2 hcaptcha, 3 friendlycaptcha, 4 geetest,
//! 5 datadome, 6 perimeterx).

/// A box in viewport CSS px: `x`, `y`, `width`, `height`. The same shape as [`crate::plan::Rect`].
use crate::plan::Rect;

/// Two numbers, a point or a size.
pub type Pair = [f64; 2];

/// A fallback offset from an anchor's top left, and the size of the part to click when it is a
/// fixed box (the Turnstile checkbox), `[0, 0]` when it is a point.
pub struct AnchorPlan {
    /// The kind the plan is for, in scan order.
    pub kind: u8,
    /// macOS and Windows agree; this is the platform-independent one.
    pub dx: f64,
    pub dy: f64,
    /// The width and height of a fixed box, or zeros for a point.
    pub size: Pair,
}

/// The anchor table: the fallback offset from the frame's top left (or the element's) for each
/// widget, from SeleniumBase (`sb_cdp.py`) and Captain (`page.ts`), as the design's table has it.
pub const ANCHORS: &[AnchorPlan] = &[
    // Turnstile: the checkbox 18 px in, vertically centred in a 24 px box.
    AnchorPlan {
        kind: 0,
        dx: 18.0,
        dy: f64::NAN,
        size: [24.0, 24.0],
    },
    // reCAPTCHA's anchor.
    AnchorPlan {
        kind: 1,
        dx: 26.0,
        dy: 35.0,
        size: [0.0, 0.0],
    },
    // hCaptcha inside Imperva's frame.
    AnchorPlan {
        kind: 2,
        dx: 30.0,
        dy: 36.0,
        size: [0.0, 0.0],
    },
    // Friendly Captcha v2's frame.
    AnchorPlan {
        kind: 3,
        dx: 27.0,
        dy: 34.0,
        size: [0.0, 0.0],
    },
    // GeeTest: the slider button, taken from its own box, so no offset.
    AnchorPlan {
        kind: 4,
        dx: 0.0,
        dy: 0.0,
        size: [0.0, 0.0],
    },
    // DataDome: taken from `div.slider` and `div.sliderTarget`, so no offset.
    AnchorPlan {
        kind: 5,
        dx: 0.0,
        dy: 0.0,
        size: [0.0, 0.0],
    },
    // PerimeterX: the button's whole box.
    AnchorPlan {
        kind: 6,
        dx: 0.0,
        dy: 0.0,
        size: [0.0, 0.0],
    },
];

/// The smallest Turnstile box a page can click: under it is the interaction-only widget.
pub const TURNSTILE_MIN: Pair = [150.0, 40.0];

/// `width` and `height` are at least [`TURNSTILE_MIN`] for a Turnstile box, and positive for
/// any other kind (`None` for a kind the table does not know).
pub fn size_gate(kind: u8, rect: Rect) -> Option<bool> {
    if usize::from(kind) >= ANCHORS.len() {
        return None;
    }
    let (w, h) = (rect[2], rect[3]);
    Some(if kind == 0 {
        w >= TURNSTILE_MIN[0] && h >= TURNSTILE_MIN[1]
    } else {
        w > 0.0 && h > 0.0
    })
}

/// SeleniumBase's badge rule: a reCAPTCHA box in the bottom right corner (past 1040 by 640 of the
/// window, and within 110 px of both edges, measured to the box's far corner) is the badge
/// reCAPTCHA shows when no checkbox is configured, and clicking it starts a grid.
pub fn is_badge(rect: Rect, viewport: Pair) -> bool {
    let (x, y) = (rect[0], rect[1]);
    let right = viewport[0] - (x + rect[2]);
    let bottom = viewport[1] - (y + rect[3]);
    x > 1040.0 && y > 640.0 && right <= 110.0 && bottom <= 110.0
}

/// The point to click from an anchor box, from the table: the box's top left plus the offset, the
/// vertical offset from the box's middle when the table says so. `None` for a kind not in the
/// table, or a box that fails its gate.
pub fn anchor_point(kind: u8, rect: Rect) -> Option<Pair> {
    let plan = ANCHORS.get(usize::from(kind))?;
    if !size_gate(kind, rect)? {
        return None;
    }
    let dy = if plan.dy.is_nan() {
        rect[3] / 2.0 - plan.size[1] / 2.0
    } else {
        plan.dy
    };
    Some([rect[0] + plan.dx, rect[1] + dy])
}

/// What a page to screen transform needs, read from the page and the window.
///
/// `zoom` is the browser's page zoom (CSS px per device independent px), `scale` the browser
/// from [`fit_transform`] (device independent px per CSS px, after zoom), or `None` before the
/// first calibration. `visual`: the visual viewport's offset and scale, for pinch zoom.
pub struct WindowFit {
    /// `Browser.getWindowForTarget`: the window's screen bounds in device independent px.
    pub window: Rect,
    /// `innerWidth` and `innerHeight`, in CSS px.
    pub inner: Pair,
    /// `Page.getLayoutMetrics.cssVisualViewport`: `offsetLeft`, `offsetTop`, `pageScaleFactor`.
    pub visual_offset: Pair,
    pub visual_scale: f64,
    /// CSS px to screen device independent px: the browser zoom times the display scale inverse.
    pub zoom: f64,
    /// The page's device pixel ratio and the display's backing scale, for the backend's units.
    pub device_pixel_ratio: f64,
    pub os_scale: f64,
    /// The chrome below the page (a docked DevTools, a download shelf), device independent px.
    pub bottom_chrome: f64,
}

/// The screen's own points for a viewport CSS px point, with no zoom and no offset: what macOS
/// receives (`CGFloat` points). The side borders are centred, which holds on Windows 10 and 11 and
/// is zero on macOS; the bottom chrome is what `fit_transform` measures.
pub fn to_screen(fit: &WindowFit, point: Pair) -> Pair {
    let dx = (point[0] - fit.visual_offset[0]) * fit.visual_scale * fit.zoom;
    let dy = (point[1] - fit.visual_offset[1]) * fit.visual_scale * fit.zoom;
    let origin_x = fit.window[0] + (fit.window[2] - fit.inner[0] * fit.zoom) / 2.0;
    let origin_y = fit.window[1] + fit.window[3] - fit.inner[1] * fit.zoom - fit.bottom_chrome;
    [origin_x + dx, origin_y + dy]
}

/// The offset between the model above and where the OS actually put the pointer, from one or two
/// observations `[client x, client y, screen x, screen y]`: the screen delta the model missed.
/// A nan in any component removes that pair from the axis' mean. `None` without a pair, or when
/// an axis has no finite value.
pub fn fit_transform(observations: &[f64], fit: &WindowFit) -> Option<Pair> {
    if observations.is_empty() || !observations.len().is_multiple_of(4) {
        return None;
    }
    let (mut sum_x, mut n_x) = (0.0, 0u32);
    let (mut sum_y, mut n_y) = (0.0, 0u32);
    for row in observations.as_chunks::<4>().0 {
        let predicted = to_screen(fit, [row[0], row[1]]);
        let ex = row[2] - predicted[0];
        let ey = row[3] - predicted[1];
        if ex.is_finite() {
            sum_x += ex;
            n_x += 1;
        }
        if ey.is_finite() {
            sum_y += ey;
            n_y += 1;
        }
    }
    if n_x == 0 || n_y == 0 {
        return None;
    }
    Some([sum_x / f64::from(n_x), sum_y / f64::from(n_y)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fit() -> WindowFit {
        WindowFit {
            window: [100.0, 50.0, 1000.0, 800.0],
            inner: [1000.0, 700.0],
            visual_offset: [0.0, 0.0],
            visual_scale: 1.0,
            zoom: 1.0,
            device_pixel_ratio: 2.0,
            os_scale: 2.0,
            bottom_chrome: 0.0,
        }
    }

    #[test]
    fn the_turnstile_gate_refuses_an_interaction_only_box() {
        assert_eq!(size_gate(0, [0.0, 0.0, 300.0, 65.0]), Some(true));
        assert_eq!(size_gate(0, [0.0, 0.0, 0.0, 0.0]), Some(false));
        assert_eq!(size_gate(0, [0.0, 0.0, 149.0, 65.0]), Some(false));
        assert_eq!(size_gate(1, [0.0, 0.0, 1.0, 1.0]), Some(true));
        assert_eq!(size_gate(9, [0.0, 0.0, 1.0, 1.0]), None);
    }

    #[test]
    fn the_badge_is_refused_in_the_corner() {
        assert!(is_badge([1100.0, 700.0, 70.0, 60.0], [1280.0, 800.0]));
        assert!(!is_badge([400.0, 300.0, 70.0, 60.0], [1280.0, 800.0]));
    }

    #[test]
    fn the_turnstile_box_is_centred_and_18_px_in() {
        assert_eq!(
            anchor_point(0, [10.0, 20.0, 300.0, 65.0]),
            Some([28.0, 40.5])
        );
        assert_eq!(anchor_point(0, [10.0, 20.0, 0.0, 0.0]), None);
        assert_eq!(
            anchor_point(1, [100.0, 200.0, 300.0, 70.0]),
            Some([126.0, 235.0])
        );
    }

    #[test]
    fn the_screen_origin_centres_the_page_in_the_window() {
        let mut f = fit();
        // inner fills the window width; the page is 700 tall in an 800 tall window, so it starts
        // 100 px below the window's top.
        assert_eq!(to_screen(&f, [0.0, 0.0]), [100.0, 150.0]);
        f.bottom_chrome = 100.0;
        assert_eq!(to_screen(&f, [0.0, 0.0]), [100.0, 50.0]);
        f.window[2] = 1010.0;
        assert_eq!(to_screen(&f, [0.0, 0.0]), [105.0, 50.0]);
    }

    #[test]
    fn zoom_and_pinch_scale_the_point() {
        let mut f = fit();
        f.zoom = 2.0;
        // The page is twice as wide as the window: the origin moves left by half the overflow,
        // and a point is twice as far from it. The page is also twice as tall as the window,
        // so a point near the top lands above the window's top.
        assert_eq!(to_screen(&f, [0.0, 100.0]), [100.0 - 500.0, -350.0]);
        assert_eq!(
            to_screen(&f, [100.0, 100.0]),
            [100.0 - 500.0 + 200.0, -350.0]
        );
        f.zoom = 1.0;
        f.visual_offset = [40.0, 0.0];
        f.visual_scale = 2.0;
        assert_eq!(to_screen(&f, [60.0, 10.0])[0], 100.0 + (60.0 - 40.0) * 2.0);
        // Pinch zoom moves the page under the point: the top of the viewport is now above the
        // window's top by the height the page gained.
        assert_eq!(to_screen(&f, [60.0, 10.0])[1], 170.0);
    }

    #[test]
    fn the_fit_is_the_mean_of_what_the_model_missed() {
        let f = fit();
        let p = to_screen(&f, [200.0, 120.0]);
        let q = to_screen(&f, [300.0, 200.0]);
        let obs = [
            200.0,
            120.0,
            p[0] + 3.0,
            p[1] - 2.0,
            300.0,
            200.0,
            q[0],
            q[1] + 4.0,
        ];
        let off = fit_transform(&obs, &f).unwrap();
        assert_eq!(off, [1.5, 1.0]);
        assert_eq!(fit_transform(&[], &f), None);
    }
}
