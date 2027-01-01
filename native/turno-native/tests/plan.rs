//! The core and its twin agree: this test pins values the oracle expects, so a change in the
//! drawing order, the persona or the seeding fails here, in Rust, before the TS side runs.
use turno_captcha_core::plan::{Level, Point, plan_move};
use turno_captcha_core::rng::{Rng, persona_for};

#[test]
fn a_move_is_one_plan_per_seed() {
    let mut a = Rng::new(123_456_789);
    let mut b = Rng::new(123_456_789);
    let persona = persona_for(5);
    let from = Point { x: 0.0, y: 0.0 };
    let to = Point { x: 300.0, y: 100.0 };
    let first = plan_move(from, to, 20.0, Level::Full, &mut a, persona);
    let second = plan_move(from, to, 20.0, Level::Full, &mut b, persona);
    assert_eq!(first, second);
    assert_eq!(a.state(), b.state());
    assert!(first.len() >= 4);
    let last = first.last().unwrap();
    assert_eq!([last[0], last[1]], [to.x, to.y]);
}

#[test]
fn the_persona_is_the_twins() {
    // personaFor(5) in humanize.ts, which the oracle checks against this one on every run.
    let p = persona_for(5);
    assert_eq!(p.speed, 0.926);
    assert_eq!(p.key_ms, 189.0);
    assert_eq!(p.bend, -1);
}
