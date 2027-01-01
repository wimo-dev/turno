//! The seeded random source, bit for bit the `Rng` of `humanize.ts` (mulberry32): 32-bit integer
//! arithmetic only, so the TS twin and this crate draw the same numbers for the same seed on
//! every platform. `normal` is the exception: it goes through `ln`, `sqrt` and `cos`, and the
//! oracle accepts a relative 1e-6 on the coordinates those draws reach.

/// One identity's stable "hand": the same speed, key pace and bend in every session.
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct Persona {
    /// Scales pointer speed: above 1 is faster.
    pub speed: f64,
    /// Mean time between two keys, in ms.
    pub key_ms: f64,
    /// Which way the pointer's curves tend to bend: 1 or -1.
    pub bend: i32,
}

/// A 32-bit FNV-1a hash of UTF-16 code units, for a seed from a name.
pub fn hash_seed(text: &[u16]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for &c in text {
        h ^= u32::from(c);
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// The state of a mulberry32 sequence. Pass it by value: the returned `Rng` is the state after
/// the draw, so a planner takes a state and gives the next one back with its plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rng {
    state: u32,
}

impl Rng {
    pub fn new(seed: u32) -> Self {
        Self { state: seed }
    }

    pub fn state(&self) -> u32 {
        self.state
    }

    #[allow(clippy::should_implement_trait)] // It takes `&mut self`; it is not an `Iterator`.
    pub fn next(&mut self) -> f64 {
        self.next_raw() as f64 / 4_294_967_296.0
    }

    /// The raw 32-bit draw `next` divides, for the calls that compare integers.
    fn next_raw(&mut self) -> u32 {
        self.state = self.state.wrapping_add(0x6d2b_79f5);
        let mut t = self.state;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        t ^ (t >> 14)
    }

    pub fn range(&mut self, min: f64, max: f64) -> f64 {
        min + (max - min) * self.next()
    }

    /// Whether a draw falls under `p`. `p >= 1` is always true and `p <= 0` never, without
    /// drawing, so a planner that takes one of the two certain branches does not spend a draw.
    pub fn chance(&mut self, p: f64) -> bool {
        if p >= 1.0 {
            return true;
        }
        if p <= 0.0 {
            return false;
        }
        self.next_raw() as f64 / 4_294_967_296.0 < p
    }

    /// A normal draw (Box-Muller), clamped to [min, max].
    pub fn normal(&mut self, mean: f64, sd: f64, min: f64, max: f64) -> f64 {
        let u = 1.0 - self.next();
        let v = self.next();
        let z = libm::sqrt(-2.0 * libm::log(u)) * libm::cos(2.0 * std::f64::consts::PI * v);
        f64::min(max, f64::max(min, mean + sd * z))
    }
}

/// The persona of a seed: `Rng(seed ^ 0x9e3779b9)`, as `personaFor` in `humanize.ts`.
pub fn persona_for(seed: u32) -> Persona {
    let mut rng = Rng::new(seed ^ 0x9e37_79b9);
    let speed_raw = rng.range(0.85, 1.2);
    // The twin rounds to three decimals before storing, so the plans see the same number.
    let speed = libm::round(speed_raw * 1000.0) / 1000.0;
    let key_ms = libm::round(rng.range(120.0, 190.0));
    let bend = if rng.chance(0.5) { 1 } else { -1 };
    Persona {
        speed,
        key_ms,
        bend,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draws_stay_in_range_and_repeat() {
        let mut a = Rng::new(42);
        let mut b = Rng::new(42);
        for _ in 0..1000 {
            let x = a.next();
            assert_eq!(x, b.next());
            assert!((0.0..1.0).contains(&x));
        }
    }

    #[test]
    fn state_advances_by_the_golden_gamma() {
        let mut rng = Rng::new(5);
        rng.next();
        assert_eq!(rng.state(), 5_u32.wrapping_add(0x6d2b_79f5));
    }

    #[test]
    fn persona_is_within_human_ranges() {
        for seed in 0..200 {
            let p = persona_for(seed);
            assert!((0.85..=1.2).contains(&p.speed));
            assert!((120.0..=190.0).contains(&p.key_ms));
            assert!(p.bend == 1 || p.bend == -1);
        }
    }

    #[test]
    fn hash_is_fnv1a() {
        assert_eq!(hash_seed(&[0x0077, 0x006f, 0x0072, 0x006b]), 0x5b98_d260);
    }
}
