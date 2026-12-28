//! Sample critical points as well as the surrounding material. A small
//! area error over an entire tube can hide a completely missing branch.

use super::{
    Microns, Point, Region, ToPrimitive, WallSettings, layer, plan, point, polar, rectangle,
    rotate, tips::reach, tube,
};
use slicer_engine::{DetailChange, WallPlan};

fn slice(source: &Region, degrees: f64) -> WallPlan {
    let input = [layer(vec![rotate(source, degrees)])];
    let options = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    plan(&input, options).unwrap()
}

fn worst(result: &WallPlan, degrees: f64, samples: Vec<Point>) -> f64 {
    let test = Region {
        boundary: samples,
        holes: vec![],
    };
    rotate(&test, degrees)
        .boundary
        .iter()
        .map(|&p| reach(p, &result.layers[0]))
        .fold(0., f64::max)
}

fn square(r: i32) -> Vec<Point> {
    rectangle(-r, -r, 2 * r).to_vec()
}

fn fin(r: i32, w: i32, length: i32) -> Vec<Point> {
    let mut points = square(r);
    points.splice(
        2..2,
        [
            point(r, -w / 2),
            point(r + length, -w / 2),
            point(r + length, w / 2),
            point(r, w / 2),
        ],
    );
    points
}

fn round_fin(r: i32, width: i32, length: i32) -> Vec<Point> {
    let radius = f64::from(r);
    let start = (f64::from(width / 2) / radius).asin();
    let mut ring: Vec<_> = (0..=180)
        .map(|i| {
            let angle = start + f64::from(i) * (std::f64::consts::TAU - 2. * start) / 180.;
            point(
                (radius * angle.cos()).round().to_i32().unwrap(),
                (radius * angle.sin()).round().to_i32().unwrap(),
            )
        })
        .collect();
    ring.extend([point(r + length, -width / 2), point(r + length, width / 2)]);
    ring
}

#[test]
fn inward_fins_survive_both_uniform_shortcuts() {
    for (t, w, length) in [
        (420, 1000, 1000),
        (420, 1300, 1000),
        (500, 1300, 1000),
        (600, 1300, 1000),
        (800, 1300, 1000),
        (1000, 1300, 1000),
        (1200, 1300, 1000),
        (1600, 1300, 1000),
        (500, 500, 2500),
        (500, 1000, 1000),
        (800, 800, 8000),
        (1200, 500, 2500),
        (500, 300, 2500),
    ] {
        let r = 15000 - t;
        for source in [
            tube(square(15000), fin(r, w, -length)),
            tube(polar(15000, 180), round_fin(r, w, -length)),
        ] {
            for degrees in [0., 17., 45.] {
                let result = slice(&source, degrees);
                let samples = (r - length..=r)
                    .step_by(100)
                    .flat_map(|x| [-w / 2, 0, w / 2].map(|y| point(x, y)))
                    .collect();
                let miss = worst(&result, degrees, samples);
                assert!(miss < 160., "{t}/{w}/{length} at {degrees}°: {miss} µm");
                let expected = (w < 340).then_some(DetailChange::Widened);
                assert!(
                    result.details.iter().map(|d| d.change).eq(expected),
                    "{:?}",
                    result.details
                );
            }
        }
    }
}

#[test]
fn omitted_inward_fins_always_have_a_warning() {
    for t in [500, 800, 1200] {
        let r = 15000 - t;
        let source = tube(square(15000), fin(r, 80, -1000));
        for degrees in [0., 17., 45., 180.] {
            let result = slice(&source, degrees);
            let miss = worst(&result, degrees, vec![point(r - 1000, 0)]);
            assert!(miss > 700.);
            assert!(
                result
                    .details
                    .iter()
                    .any(|d| d.change == DetailChange::BelowMinimum),
                "{t} at {degrees}°: {miss} µm, {:?}",
                result.details
            );
        }
    }
}

#[test]
fn frames_and_elbows_keep_their_outside_corners() {
    for t in [800, 1000, 1200, 1600, 2000] {
        let elbow = Region {
            boundary: vec![
                point(0, 0),
                point(15000, 0),
                point(15000, t),
                point(t, t),
                point(t, 15000),
                point(0, 15000),
            ],
            holes: vec![],
        };
        for degrees in [0., 17., 45.] {
            for source in [
                tube(fin(12000, 500, 2500), square(12000 - t)),
                tube(square(12000), fin(12000 - t, 500, -2500)),
            ] {
                let result = slice(&source, degrees);
                let miss = worst(&result, degrees, square(12000));
                assert!(miss < 110., "frame {t} at {degrees}°: {miss} µm");
            }
            let samples = (0..=t)
                .step_by(100)
                .flat_map(|x| (0..=t).step_by(100).map(move |y| point(x, y)))
                .collect();
            let miss = worst(&slice(&elbow, degrees), degrees, samples);
            assert!(miss < 120., "elbow {t} at {degrees}°: {miss} µm");
        }
    }
}

#[test]
fn both_lips_of_a_slot_are_covered() {
    for (t, w) in [(1000, 400), (1600, 400), (1600, 1000), (2400, 3000)] {
        let r = 15000 - t;
        // The 2.4 mm band has fill and uses the regular wall
        // bevel rather than a local-width turn.
        let limit = if t > 2020 { 215. } else { 165. };
        for (radius, source) in [
            (15000, tube(round_fin(15000, w, -t / 2), polar(r, 180))),
            (r, tube(polar(15000, 180), round_fin(r, w, t / 2))),
        ] {
            for degrees in [0., 17., 45.] {
                let result = slice(&source, degrees);
                let x = (f64::from(radius).powi(2) - f64::from(w / 2).powi(2))
                    .sqrt()
                    .round()
                    .to_i32()
                    .unwrap();
                let miss = worst(&result, degrees, vec![point(x, w / 2), point(x, -w / 2)]);
                assert!(miss < limit, "slot {radius}/{w} at {degrees}°: {miss} µm");
            }
        }
    }
}

fn box_ring(x: i32, width: i32) -> Vec<Point> {
    vec![
        point(x, 0),
        point(x, 10000),
        point(x + width, 10000),
        point(x + width, 0),
    ]
}

fn frame(w: i32, gap: i32) -> Region {
    Region {
        boundary: vec![
            point(-2000, -2000),
            point(gap * 2 + w + 2000, -2000),
            point(gap * 2 + w + 2000, 12000),
            point(-2000, 12000),
        ],
        holes: vec![box_ring(0, gap), box_ring(gap + w, gap)],
    }
}

#[test]
fn an_internal_rib_widens_unless_it_would_seal_an_opening() {
    for (w, gap) in [(150, 10000), (250, 1500), (300, 600), (150, 105), (150, 85)] {
        for degrees in [0., 17., 45.] {
            let result = slice(&frame(w, gap), degrees);
            let miss = worst(&result, degrees, vec![point(gap + w / 2, 5000)]);
            let room = 2 * gap + w > 340;
            let expected = if room {
                DetailChange::Widened
            } else {
                DetailChange::InsufficientClearance
            };
            assert!(
                result.details.iter().any(|d| d.change == expected),
                "{w}/{gap} at {degrees}°: {miss} µm; {:?}",
                result.details
            );
            assert_eq!(miss < 1., room);
        }
    }
}

fn fork(gap: i32, width: i32) -> Region {
    let x = 150 + gap;
    Region {
        boundary: vec![
            point(-5000, -5000),
            point(5000, -5000),
            point(5000, 0),
            point(x + width, 0),
            point(x + width, 4500),
            point(x, 4500),
            point(x, 0),
            point(150, 0),
            point(150, 6000),
            point(0, 6000),
            point(0, 0),
            point(-5000, 0),
        ],
        holes: vec![],
    }
}

#[test]
fn exterior_slots_and_competing_beads_stay_separate() {
    for (gap, width) in [(85, 1500), (105, 1500), (145, 150), (205, 150)] {
        for degrees in [0., 17., 45., 180.] {
            let result = slice(&fork(gap, width), degrees);
            let both = gap > 95 && (width >= 340 || gap > 190);
            let longer = worst(&result, degrees, vec![point(75, 3000)]);
            let shorter = worst(&result, degrees, vec![point(150 + gap + width / 2, 3000)]);
            let warnings = result
                .details
                .iter()
                .filter(|d| d.change == DetailChange::InsufficientClearance)
                .count();
            assert_eq!(
                warnings,
                usize::from(!both),
                "{gap}/{width} at {degrees}°: {longer}/{shorter} {:?}",
                result.details
            );
            assert_eq!(longer < 1., gap > 95);
            if width == 150 {
                assert_eq!(shorter < 1., both);
            }
        }
    }
}
