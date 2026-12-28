//! Measure the union of round-ended moves and the fill, not the amount
//! extruded. Duplicate lines elsewhere cannot compensate for a blunt tip.

use super::{
    Angle, FillRule, IntStrokeStyle, Microns, Overlay, OverlayRule, Point, Region, ToPrimitive,
    WallLayer, WallSettings, area, contour, layer, plan, point, rotate, shape,
};
use i_overlay::mesh::int::{arc::ArcOptions, style::IntLineCap};

fn missing(input: &Region, output: &WallLayer, step: Angle) -> f64 {
    let mut coverage = output.interior.iter().map(shape).collect::<Vec<_>>();
    let mut overlay = Overlay::new(0);
    let cap = IntLineCap::Round(ArcOptions {
        max_step: step,
        ..ArcOptions::default()
    });
    for (a, b, width) in output.walls.iter().flat_map(|wall| wall.segments()) {
        let style = IntStrokeStyle::new(2 * width.0)
            .start_cap(cap.clone())
            .end_cap(cap.clone());
        coverage.extend(overlay.stroke(&contour(&[a, b]), &style, false));
    }
    let mut all = Overlay::from_subj_and_clip(&[shape(input)], &coverage);
    area(&all.overlay(OverlayRule::Difference, FillRule::NonZero)) / 1e6
}

pub(super) fn reach(tip: Point, output: &WallLayer) -> f64 {
    output
        .walls
        .iter()
        .flat_map(|wall| wall.segments())
        .map(|(a, b, w)| {
            let (x, y) = (f64::from(tip.x.0 - a.x.0), f64::from(tip.y.0 - a.y.0));
            let (dx, dy) = (f64::from(b.x.0 - a.x.0), f64::from(b.y.0 - a.y.0));
            let t = ((x * dx + y * dy) / (dx * dx + dy * dy).max(1.)).clamp(0., 1.);
            (x - t * dx).hypot(y - t * dy) - f64::from(w.0) * 0.5
        })
        .fold(f64::INFINITY, f64::min)
}

fn sample(source: &Region, tips: usize, degrees: f64, step: Angle) -> (f64, f64, usize) {
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let input = [layer(vec![rotate(source, degrees)])];
    let part = &input[0].regions[0];
    let result = plan(&input, settings).unwrap();
    let output = &result.layers[0];
    let unfilled = missing(part, output, step);
    let start = part
        .boundary
        .iter()
        .step_by(2)
        .take(tips)
        .map(|&p| reach(p, output))
        .fold(0., f64::max);
    assert!(
        result.details.is_empty(),
        "{degrees}° {:?}: {:?}",
        source.boundary.first(),
        result.details.first()
    );
    assert!(
        output
            .walls
            .iter()
            .flat_map(|w| &w.widths)
            .all(|w| (340..=679).contains(&w.0))
    );
    (unfilled, start, output.walls.len())
}

fn check(source: &Region, tips: usize, degrees: f64) -> (f64, f64, usize) {
    let (miss, start, count) = sample(source, tips, degrees, Angle::from_bits(1 << 26));
    eprintln!(
        "{tips} tips, {degrees}°: {miss:.3} mm² missing, worst start {start:.1} µm, {count} paths"
    );
    (miss, start, count)
}

fn check_rotations(source: &Region, tips: usize, half: f64, limit: f64) {
    // The first centre is one minimum radius from both sides.
    let ideal = 170. / half.sin() - 170.;
    let mut baseline = None;
    for degrees in [0., 7., 17.] {
        let (miss, start, count) = check(source, tips, degrees);
        let (first, paths) = *baseline.get_or_insert((start, count));
        assert!(miss <= limit && start <= ideal + 50.);
        assert!((start - first).abs() <= 5.);
        assert_eq!(count, paths);
    }
}

fn star(n: i32, outer: f64, inner: f64) -> Region {
    let step = std::f64::consts::PI / f64::from(n);
    let boundary = (0..2 * n)
        .map(|i| {
            let (s, c) = (step * f64::from(i)).sin_cos();
            let r = if i % 2 == 0 { outer } else { inner };
            point(
                (r * c).round().to_i32().unwrap(),
                (r * s).round().to_i32().unwrap(),
            )
        })
        .collect();
    Region {
        boundary,
        holes: vec![],
    }
}

#[test]
fn stars_reach_every_point_at_every_rotation() {
    for (n, inner, limit) in [
        (5, 5000., 3.4),
        (5, 8000., 1.),
        (6, 9000., 0.9),
        (8, 9000., 1.9),
        (12, 14000., 1.1),
    ] {
        let step = std::f64::consts::PI / f64::from(n);
        let star = star(n, 20_000., inner);
        let half = (inner * step.sin()).atan2(20_000. - inner * step.cos());
        check_rotations(&star, n.to_usize().unwrap(), half, limit);
    }
}

#[test]
fn spikes_reach_the_first_printable_disc() {
    for angle in [8_f64, 12., 16., 20., 25., 30., 40., 50., 60., 75., 90.] {
        let half = angle.to_radians() / 2.;
        let w = (12_000. * half.tan()).to_i32().unwrap();
        let spike = Region {
            boundary: vec![
                point(0, 0),
                point(12_000, -w),
                point(12_000, -9000),
                point(18_000, -9000),
                point(18_000, 9000),
                point(12_000, 9000),
                point(12_000, w),
            ],
            holes: vec![],
        };
        check_rotations(&spike, 1, half, 0.7);
    }
}

fn fin(w: i32, h: i32, attached: bool) -> Region {
    let mut boundary = vec![point(0, 0), point(h, -w / 2)];
    if attached {
        boundary.extend([
            point(h, -5000),
            point(h + 8000, -5000),
            point(h + 8000, 5000),
            point(h, 5000),
        ]);
    }
    boundary.push(point(h, w / 2));
    Region {
        boundary,
        holes: vec![],
    }
}

#[test]
fn isolated_points_keep_their_printable_length() {
    for (w, h, limit) in [
        (1000, 10000, 0.94),
        (1500, 10000, 1.09),
        (2000, 10000, 0.89),
        (2000, 30000, 3.12),
        (2300, 30000, 2.22),
    ] {
        let half = (f64::from(w) / f64::from(2 * h)).atan();
        check_rotations(&fin(w, h, false), 1, half, limit);
    }
    for (w, h, limit) in [(1000, 10000, 0.89), (1800, 20000, 1.78)] {
        let diamond = Region {
            boundary: vec![
                point(0, 0),
                point(h / 2, -w / 2),
                point(h, 0),
                point(h / 2, w / 2),
            ],
            holes: vec![],
        };
        check_rotations(&diamond, 2, (f64::from(w) / f64::from(h)).atan(), limit);
    }
    let (s, c) = (std::f64::consts::PI / 5.).sin_cos();
    check_rotations(
        &star(5, 3000., 1200.),
        5,
        (0.4 * s).atan2(1. - 0.4 * c),
        1.16,
    );
}

#[test]
fn a_faceted_point_can_cross_several_edges_before_the_first_bead() {
    let side = |i: i32, sign: i32| point(i * 200, sign * i * (60 - i) * 5 / 6);
    let lens = Region {
        boundary: (0..=60)
            .map(|i| side(i, -1))
            .chain((1..60).rev().map(|i| side(i, 1)))
            .collect(),
        holes: vec![],
    };
    for angle in [0., 17., 63.] {
        let (miss, start, _) = check(&lens, 1, angle);
        assert!(miss < 0.3 && start < 650.);
    }
}

#[test]
fn short_sides_still_use_the_regular_loops() {
    for s in (1000..=4000).step_by(500) {
        let even = fin(s, s * 866 / 1000, false);
        let right = Region {
            boundary: vec![point(0, 0), point(s, 0), point(0, s)],
            holes: vec![],
        };
        let square = Region {
            boundary: vec![point(0, 0), point(s, 0), point(s, s), point(0, s)],
            holes: vec![],
        };
        for angle in [0., 17., 63.] {
            for (shape, limit, reach) in [
                (&square, 0.15, 170.),
                (&even, 0.45, 350.),
                (&right, 0.45, 180.),
            ] {
                let (miss, start, _) = check(shape, 1, angle);
                assert!(
                    miss < limit && start < reach,
                    "{angle}° {s} µm: {miss} mm², {start} µm"
                );
            }
        }
    }
}

// Sixteen-sided caps cost at most 7 µm radially in the sweep. Check
// changes from step to step, not just the two ends of each range.
fn sweep(degrees: f64, tips: usize, cases: impl Iterator<Item = (i32, Region, f64)>) {
    let mut last: Option<f64> = None;
    let mut max_step = 0.0f64;
    let mut max_error = 0.0f64;
    for (size, shape, ideal) in cases {
        let (miss, start, _) = sample(&shape, tips, degrees, Angle::from_bits(1 << 28));
        max_step = max_step.max((miss - last.unwrap_or(miss)).abs());
        max_error = max_error.max((start - ideal).abs());
        assert!(
            max_step < 0.25 && max_error < 20. && miss < 1.1,
            "{degrees}° {size} µm: {miss} mm², Δ{max_step}, start {start} µm vs {ideal} µm"
        );
        last = Some(miss);
    }
    eprintln!(
        "{degrees}° {tips} tips: maximum change {max_step:.3} mm², reach error {max_error:.1} µm"
    );
}

#[test]
fn pointed_islands_and_attached_fins() {
    for degrees in [0., 17., 63.] {
        for attached in [false, true] {
            sweep(
                degrees,
                1,
                (600..=4000).step_by(100).map(|w| {
                    let half = (f64::from(w) / 20000.).atan();
                    (w, fin(w, 10000, attached), 170. / half.sin() - 170.)
                }),
            );
        }
        let (s, c) = (std::f64::consts::PI / 5.).sin_cos();
        let half = (0.4 * s).atan2(1. - 0.4 * c);
        sweep(
            degrees,
            5,
            (2000..=10000).step_by(100).map(|r| {
                (
                    r,
                    star(5, f64::from(r), 0.4 * f64::from(r)),
                    170. / half.sin() - 170.,
                )
            }),
        );
    }
}
