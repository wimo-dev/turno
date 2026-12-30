//! Pointer plans as packed rows: `x`, `y`, the wait before the move in ms, and the CDP button
//! mask (0 none, 1 left). The twin is `packages/browser/src/captcha-core/plan.ts`; the two draw
//! in the same order, so the same seed gives the same array.
//!
//! Every function is a whole plan, never a step: the addon call costs about a hundred
//! nanoseconds, and a plan of thirty steps costs one call.

use crate::rng::{Persona, Rng};

/// A box in viewport CSS px: `x`, `y`, `width`, `height`.
pub type Rect = [f64; 4];

/// One row of a packed plan: `x`, `y`, `wait_ms`, `buttons`.
pub type PlanRow = [f64; 4];

/// The level an action runs at. `light` is the steady pace, `full` adds the ease and the
/// reading pauses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Light,
    Full,
}

/// The most points a path may take, so a caller cannot ask for an unbounded walk.
pub const MAX_STEPS: usize = 4096;
/// A hold never lasts longer than this, whatever the progress signal says.
pub const HOLD_CAP_MS: f64 = 15_000.0;

const STEP_MS: f64 = 16.0;

/// A point in viewport CSS px.
#[derive(Clone, Copy, Debug)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

fn dist(a: Point, b: Point) -> f64 {
    libm::hypot(b.x - a.x, b.y - a.y)
}

fn bezier(p0: Point, p1: Point, p2: Point, p3: Point, t: f64) -> Point {
    let u = 1.0 - t;
    let a = u * u * u;
    let b = 3.0 * u * u * t;
    let c = 3.0 * u * t * t;
    let d = t * t * t;
    Point {
        x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
        y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
    }
}

/// Minimum-jerk position profile: slow start, fast middle, slow end.
fn minimum_jerk(t: f64) -> f64 {
    t * t * t * (10.0 - 15.0 * t + 6.0 * t * t)
}

/// How long a move takes at each level, before the persona's speed (`moveDuration`).
pub fn move_duration(distance: f64, target_width: f64, level: Level, rng: &mut Rng) -> f64 {
    if distance < 1.0 {
        return 0.0;
    }
    match level {
        Level::Light => (80.0 + 0.2 * distance).clamp(90.0, 420.0) * rng.range(0.85, 1.15),
        Level::Full => {
            let bits = libm::log2(distance / f64::max(8.0, target_width) + 1.0);
            (110.0 + 140.0 * bits) * rng.range(0.9, 1.15)
        }
    }
}

fn curve(
    from: Point,
    to: Point,
    duration: f64,
    level: Level,
    rng: &mut Rng,
    persona: Persona,
) -> Vec<PlanRow> {
    let dx = to.x - from.x;
    let dy = to.y - from.y;
    let distance = libm::hypot(dx, dy);
    if distance < 1.0 || duration <= 0.0 {
        return vec![[to.x, to.y, 0.0, 0.0]];
    }
    let nx = -dy / distance;
    let ny = dx / distance;
    let spread = f64::min(
        180.0,
        distance * if level == Level::Full { 0.34 } else { 0.3 },
    );
    let side = if rng.chance(0.75) {
        persona.bend
    } else {
        -persona.bend
    };
    let side = f64::from(side);
    let c1 = rng.range(0.15, 0.45);
    let c2 = rng.range(0.55, 0.85);
    let h1 = rng.range(0.55, 1.0) * spread;
    let h2 = rng.range(0.25, 0.75) * spread;
    let p1 = Point {
        x: from.x + dx * c1 + nx * side * h1,
        y: from.y + dy * c1 + ny * side * h1,
    };
    let p2 = Point {
        x: from.x + dx * c2 + nx * side * h2,
        y: from.y + dy * c2 + ny * side * h2,
    };
    let count = usize::max(4, libm::round(duration / STEP_MS) as usize);
    let mut steps = Vec::with_capacity(count);
    for i in 1..=count {
        let t = i as f64 / count as f64;
        let p = bezier(
            from,
            p1,
            p2,
            to,
            if level == Level::Full {
                minimum_jerk(t)
            } else {
                t
            },
        );
        let jitter = if level == Level::Full && i < count {
            0.6
        } else {
            0.0
        };
        let (jx, jy) = if jitter != 0.0 {
            (
                rng.normal(0.0, jitter, f64::NEG_INFINITY, f64::INFINITY),
                rng.normal(0.0, jitter, f64::NEG_INFINITY, f64::INFINITY),
            )
        } else {
            (0.0, 0.0)
        };
        steps.push([
            p.x + jx,
            p.y + jy,
            (duration / count as f64) * rng.range(0.8, 1.2),
            0.0,
        ]);
    }
    steps
}

/// The pointer path from `from` to `to` (which ends exactly on `to`), with the wait before each
/// position. `target_width` is the smaller side of the target, for Fitts' law.
pub fn plan_move(
    from: Point,
    to: Point,
    target_width: f64,
    level: Level,
    rng: &mut Rng,
    persona: Persona,
) -> Vec<PlanRow> {
    let distance = dist(from, to);
    if distance < 1.0 {
        return Vec::new();
    }
    let duration = move_duration(distance, target_width, level, rng) / persona.speed;
    if level == Level::Full && distance > 250.0 && rng.chance(0.7) {
        let ux = (to.x - from.x) / distance;
        let uy = (to.y - from.y) / distance;
        let past = f64::min(40.0, distance * rng.range(0.03, 0.07));
        let sideways = rng.normal(0.0, past / 3.0, f64::NEG_INFINITY, f64::INFINITY);
        let over = Point {
            x: to.x + ux * past - uy * sideways,
            y: to.y + uy * past + ux * sideways,
        };
        let mut first = curve(from, over, duration * 0.85, level, rng, persona);
        let back_duration = rng.range(90.0, 170.0) / persona.speed;
        let back = curve(over, to, back_duration, Level::Light, rng, persona);
        let mut it = back.into_iter();
        if let Some(mut start) = it.next() {
            // The eye sees the miss before the hand corrects.
            start[2] += rng.range(40.0, 110.0);
            first.push(start);
        }
        first.extend(it);
        return first;
    }
    curve(from, to, duration, level, rng, persona)
}

/// A point inside the box: near the middle, never the exact center and never on the edge.
pub fn pick_point(box_: Rect, rng: &mut Rng) -> Point {
    let fx = rng.normal(0.5, 0.12, 0.2, 0.8);
    let fy = rng.normal(0.5, 0.12, 0.25, 0.75);
    Point {
        x: box_[0] + box_[2] * fx,
        y: box_[1] + box_[3] * fy,
    }
}

/// The pauses around a click, in ms: the wait after arriving and the time the button stays down.
pub fn click_timing(level: Level, rng: &mut Rng) -> (f64, f64) {
    match level {
        Level::Light => (rng.range(10.0, 50.0), rng.range(40.0, 90.0)),
        Level::Full => (rng.range(60.0, 200.0), rng.normal(90.0, 25.0, 45.0, 170.0)),
    }
}

/// A pause to look at a page acted on for the first time (`full` only), in ms.
pub fn reading_pause(rng: &mut Rng) -> f64 {
    rng.range(250.0, 800.0)
}

/// How long a key stays down, in ms.
pub fn key_hold(level: Level, rng: &mut Rng) -> f64 {
    match level {
        Level::Light => rng.range(30.0, 70.0),
        Level::Full => rng.normal(75.0, 20.0, 35.0, 140.0),
    }
}

/// Whether a character is one the full level pauses longer after.
fn closes_a_phrase(c: u16) -> bool {
    matches!(c as u8, b'.' | b',' | b';' | b':' | b'!' | b'?') && c < 0x80
}

/// The wait before each character of `text` (the first one included: the hand moves to the
/// keyboard), in ms. `light`: the persona's pace with jitter. `full`: a skewed draw around the
/// pace, faster inside a word than across a space, longer after punctuation, and now and then a
/// pause to think. `pace` scales the `light` delays. The text is read as UTF-16 code units, as
/// the twin's `[...text]` iterates code points; an emoji is two units here and one character
/// there, which the twin's caller never passes (text typed is ASCII and letters).
pub fn key_delays(
    text: &[u16],
    level: Level,
    rng: &mut Rng,
    persona: Persona,
    pace: f64,
) -> Vec<f64> {
    let mut out = Vec::with_capacity(text.len());
    let mut prev: Option<u16> = None;
    for (i, &unit) in text.iter().enumerate() {
        if level == Level::Light {
            out.push(persona.key_ms * rng.range(0.6, 1.3) * 0.8 * pace);
            prev = Some(unit);
            continue;
        }
        // A log-normal draw: most keys near the pace, a long tail of slower ones.
        let mut wait = persona.key_ms * libm::exp(rng.normal(-0.1, 0.35, -1.0, 1.2));
        match prev {
            Some(0x20) => wait += rng.range(40.0, 160.0),
            Some(c) if closes_a_phrase(c) => wait += rng.range(120.0, 300.0),
            _ => {}
        }
        if i == 0 {
            wait += rng.range(80.0, 200.0);
        } else if rng.chance(0.03) {
            wait += rng.range(300.0, 800.0);
        }
        out.push(wait);
        prev = Some(unit);
    }
    out
}

/// Options of `plan_drag`.
#[derive(Clone, Copy, Debug, Default)]
pub struct DragOptions {
    /// How far past the answer the pointer runs before it comes back, in px.
    pub overshoot: f64,
    /// Release right where the run stops instead of correcting back (DataDome's drop).
    pub release_at_overshoot: bool,
}

/// A drag from `from` to `to`: an eased-out run of 22 to 32 steps, a settle of up to four short
/// steps onto the answer, and the button released on it; on release-at-overshoot, the hand lets
/// go where the run stopped, `overshoot` px past the target.
pub fn plan_drag(
    from: Point,
    to: Point,
    opts: DragOptions,
    level: Level,
    rng: &mut Rng,
    persona: Persona,
) -> Vec<PlanRow> {
    let distance = dist(from, to);
    if distance < 1.0 {
        return Vec::new();
    }
    let overshoot = opts.overshoot.max(0.0);
    let release = opts.release_at_overshoot;
    let count = libm::round(rng.range(22.0, 32.0)) as usize;
    let total_ms =
        (if level == Level::Full { 780.0 } else { 520.0 }) * rng.range(0.9, 1.15) / persona.speed;
    let ux = (to.x - from.x) / distance;
    let uy = (to.y - from.y) / distance;
    let (nx, ny) = (-uy, ux);
    let drift = rng.normal(0.0, 0.5, f64::NEG_INFINITY, f64::INFINITY);
    // The run stops at the release point: the answer itself and a settle back to it with the
    // sideways drift taken out on the way, or, on release-at-overshoot, past it and let go there.
    let stop = Point {
        x: to.x + ux * overshoot + if release { nx * drift } else { 0.0 },
        y: to.y + uy * overshoot + if release { ny * drift } else { 0.0 },
    };
    let mut out = Vec::with_capacity(count + 4);
    for i in 1..=count {
        let t = i as f64 / count as f64;
        let e = 1.0 - (1.0 - t).powi(3);
        out.push([
            from.x + (stop.x - from.x) * e,
            from.y + (stop.y - from.y) * e,
            // Wall-clock ms only feed the waits, so they are whole numbers: the product of two
            // floats can land a last bit apart in V8 and here, and the rows must match exactly.
            libm::round((total_ms / count as f64) * rng.range(0.85, 1.15)),
            1.0,
        ]);
    }
    if !release && overshoot > 0.0 {
        let settle = usize::max(1, usize::min(4, libm::round(overshoot / 2.0) as usize));
        let hold = rng.range(40.0, 110.0);
        for i in 1..=settle {
            let t = i as f64 / settle as f64;
            out.push([
                stop.x + (to.x - stop.x) * t,
                stop.y + (to.y - stop.y) * t,
                if i == 1 {
                    libm::round(hold)
                } else {
                    libm::round(rng.range(10.0, 30.0))
                },
                1.0,
            ]);
        }
    }
    if release {
        // Released where the run stopped, past the target, still holding the button: that is the
        // drop point the slider expects.
        out.push([stop.x, stop.y, libm::round(rng.range(20.0, 60.0)), 1.0]);
    } else {
        let wait = if overshoot == 0.0 {
            libm::round(rng.range(10.0, 30.0))
        } else {
            libm::round(rng.range(20.0, 60.0))
        };
        out.push([to.x, to.y, wait, 0.0]);
    }
    out
}

/// Options of `plan_hold`.
#[derive(Clone, Copy, Debug)]
pub struct HoldOptions {
    /// Random micro-move radius inside the button, in px.
    pub wander: f64,
    /// Mean time between micro-moves, in ms.
    pub wander_ms: f64,
}

impl Default for HoldOptions {
    fn default() -> Self {
        Self {
            wander: 1.5,
            wander_ms: 45.0,
        }
    }
}

/// A press and hold inside `box`: the button down, micro-moves inside the button at a human rate
/// until `hold_ms`, then the button up on the last point. The player moves the pointer onto the
/// first point before the plan starts.
pub fn plan_hold(box_: Rect, hold_ms: f64, opts: HoldOptions, rng: &mut Rng) -> Vec<PlanRow> {
    let point = pick_point(box_, rng);
    let mut rows = Vec::new();
    let held = hold_ms.clamp(0.0, HOLD_CAP_MS);
    let mut elapsed = 0.0;
    let (mut x, mut y) = (point.x, point.y);
    let left = box_[0] + 1.0;
    let right = box_[0] + box_[2] - 1.0;
    let top = box_[1] + 1.0;
    let bottom = box_[1] + box_[3] - 1.0;
    while elapsed < held {
        // At least a millisecond even when what is left is less: a zero wait would be a second
        // row at the same instant, and the twin would draw a different number of rows.
        let wait = libm::round(f64::min(
            held - elapsed,
            opts.wander_ms * rng.range(0.6, 1.4),
        ))
        .max(1.0);
        elapsed += wait;
        x = f64::min(
            right,
            f64::max(
                left,
                x + rng.normal(0.0, opts.wander / 2.0, f64::NEG_INFINITY, f64::INFINITY),
            ),
        );
        y = f64::min(
            bottom,
            f64::max(
                top,
                y + rng.normal(0.0, opts.wander / 2.0, f64::NEG_INFINITY, f64::INFINITY),
            ),
        );
        rows.push([x, y, wait, 1.0]);
    }
    rows.push([x, y, libm::round(rng.range(20.0, 60.0)), 0.0]);
    rows
}

/// A drag along a polyline (the ball path of GeeTest's canvas type): the points are walked with
/// the ease of `plan_drag` per segment and a short pause on each vertex, button held throughout.
pub fn plan_along(points: &[Point], level: Level, rng: &mut Rng, persona: Persona) -> Vec<PlanRow> {
    if points.len() < 2 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for pair in points.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let segment = dist(a, b);
        if segment < 0.5 {
            continue;
        }
        let count = usize::max(
            4,
            libm::round(segment / (if level == Level::Full { 6.0 } else { 10.0 })) as usize,
        );
        let total_ms = (segment / persona.speed) * rng.range(2.2, 3.2);
        for k in 1..=count {
            let t = k as f64 / count as f64;
            let e = 1.0 - (1.0 - t).powi(3);
            out.push([
                a.x + (b.x - a.x) * e,
                a.y + (b.y - a.y) * e,
                libm::round((total_ms / count as f64) * rng.range(0.85, 1.15)),
                1.0,
            ]);
        }
    }
    let last = points[points.len() - 1];
    out.push([last.x, last.y, libm::round(rng.range(20.0, 60.0)), 0.0]);
    out
}

/// A pairing of two sides, greedy and by score: each item takes the other side's best unclaimed
/// partner, and a best score under `min_pair` leaves it unpaired (`icon` and `word` clips, in the
/// order the prompt asks for).
pub fn assign_pairs(scores: &[Vec<f64>], min_pair: f64) -> Vec<Option<usize>> {
    let mut taken = vec![false; scores.iter().map(Vec::len).max().unwrap_or(0)];
    let mut out = Vec::with_capacity(scores.len());
    for row in scores {
        let mut best: Option<(usize, f64)> = None;
        for (j, &score) in row.iter().enumerate() {
            if taken[j] || score < min_pair {
                continue;
            }
            // The first of equals wins, so the order is the same across runs and platforms.
            if best.is_none_or(|(_, b)| score > b) {
                best = Some((j, score));
            }
        }
        match best {
            Some((j, _)) => {
                taken[j] = true;
                out.push(Some(j));
            }
            None => out.push(None),
        }
    }
    out
}

/// A cell of the swap puzzle's board, in row-major order, and the cell it trades places with.
pub type Swap = (usize, usize);

/// The board's lines of `length` cells, across, down and on the two diagonals, each with its cell
/// indices in order. A board smaller than the line has no line.
pub fn lines(size: usize, length: usize) -> Vec<Vec<usize>> {
    let mut out = Vec::new();
    if size < length {
        return out;
    }
    for r in 0..size {
        for c in 0..=size - length {
            out.push((0..length).map(|k| r * size + c + k).collect());
        }
    }
    for c in 0..size {
        for r in 0..=size - length {
            out.push((0..length).map(|k| (r + k) * size + c).collect());
        }
    }
    for r in 0..=size - length {
        for c in 0..=size - length {
            out.push((0..length).map(|k| (r + k) * size + c + k).collect());
            out.push(
                (0..length)
                    .map(|k| (r + k) * size + (c + length - 1 - k))
                    .collect(),
            );
        }
    }
    out
}

/// The one swap that completes a line of three on the `size` by `size` board: the line that has two
/// of one kind and a third kind, and the two cells that trade places to complete it. A board that
/// already holds a line has nothing to swap.
pub fn find_swap(board: &[u8], size: usize) -> Option<Swap> {
    if size == 0 || board.len() != size * size {
        return None;
    }
    let all = lines(size, 3);
    if all
        .iter()
        .any(|line| line.iter().all(|&i| board[i] == board[line[0]]))
    {
        return None;
    }
    for line in all {
        let cells: Vec<u8> = line.iter().map(|&i| board[i]).collect();
        if cells[0] == cells[1] && cells[1] == cells[2] {
            continue;
        }
        // Two of the line's kinds agree: the odd cell must take a kind from somewhere else.
        let (pair, odd) = if cells[0] == cells[1] {
            (cells[0], 2)
        } else if cells[0] == cells[2] {
            (cells[0], 1)
        } else if cells[1] == cells[2] {
            (cells[1], 0)
        } else {
            continue;
        };
        let want = pair;
        let odd_at = line[odd];
        // The nearest cell outside the line that already holds the kind it needs.
        for (i, &kind) in board.iter().enumerate() {
            if kind == want && !line.contains(&i) {
                return Some((odd_at, i));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::persona_for;

    #[test]
    fn click_timing_stays_inside_the_measured_bands() {
        for seed in 0..500 {
            let mut rng = Rng::new(seed);
            let (before, press) = click_timing(Level::Light, &mut rng);
            assert!((10.0..=50.0).contains(&before));
            assert!((40.0..=90.0).contains(&press));
            let (before, press) = click_timing(Level::Full, &mut rng);
            assert!((60.0..=200.0).contains(&before));
            assert!((45.0..=170.0).contains(&press));
        }
    }

    #[test]
    fn key_delays_are_one_per_code_unit_and_follow_the_pace() {
        let persona = persona_for(5);
        let mut rng = Rng::new(9);
        let text: Vec<u16> = "hello, world".encode_utf16().collect();
        let light = key_delays(&text, Level::Light, &mut rng, persona, 1.0);
        assert_eq!(light.len(), text.len());
        let mut rng = Rng::new(9);
        let full = key_delays(&text, Level::Full, &mut rng, persona, 1.0);
        assert_eq!(full.len(), text.len());
        assert!(full.iter().all(|w| *w > 0.0));
        // The first key waits for the hand to reach the keyboard.
        assert!(full[0] >= persona.key_ms * 0.6 + 80.0);
    }

    #[test]
    fn key_hold_is_a_press_a_person_makes() {
        for seed in 0..300 {
            let mut rng = Rng::new(seed);
            assert!((30.0..=70.0).contains(&key_hold(Level::Light, &mut rng)));
            assert!((35.0..=140.0).contains(&key_hold(Level::Full, &mut rng)));
            assert!((250.0..=800.0).contains(&reading_pause(&mut rng)));
        }
    }
}
