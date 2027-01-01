use criterion::{Criterion, Throughput};
use std::hint::black_box;
use std::time::Duration;
use turno_captcha_core::plan::{Point, plan_along, plan_drag, plan_hold, plan_move};
use turno_captcha_core::{DragOptions, HoldOptions, Level, Persona, Rng};

// A stable symbol for Callgrind to exclude startup and fixture construction.
#[inline(never)]
#[unsafe(export_name = "turno_plans")]
fn plans(distance: f64) -> usize {
    let mut rng = Rng::new(black_box(7));
    let persona = Persona {
        speed: 1.0,
        key_ms: 150.0,
        bend: 1,
    };
    let from = Point { x: 0.0, y: 0.0 };
    let to = Point {
        x: distance,
        y: distance / 3.0,
    };
    let mut total = plan_move(from, to, 20.0, Level::Full, &mut rng, persona).len();
    total += plan_drag(
        from,
        to,
        DragOptions {
            overshoot: 4.0,
            release_at_overshoot: false,
        },
        Level::Full,
        &mut rng,
        persona,
    )
    .len();
    total += plan_hold(
        [0.0, 0.0, 64.0, 40.0],
        900.0,
        HoldOptions::default(),
        &mut rng,
    )
    .len();
    total += plan_along(
        &[from, to, Point { x: 10.0, y: 40.0 }],
        Level::Light,
        &mut rng,
        persona,
    )
    .len();
    total
}

fn main() {
    if std::env::args().any(|a| a == "--instructions") {
        black_box(plans(600.0));
        return;
    }
    let mut c = Criterion::default().configure_from_args();
    // One call is microseconds: enough samples that the estimate settles in seconds.
    let mut group = c.benchmark_group("plan");
    group
        .sample_size(200)
        .measurement_time(Duration::from_secs(3));
    for distance in [40.0, 600.0, 2000.0] {
        group.throughput(Throughput::Elements(1));
        group.bench_function(format!("move_drag_hold_along/{distance}"), |b| {
            b.iter(|| plans(black_box(distance)))
        });
    }
    group.finish();
    let _ = &mut c;
}
