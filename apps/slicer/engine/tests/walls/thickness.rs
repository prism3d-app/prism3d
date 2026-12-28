//! Compare swept paths and fill with the original region. The material
//! total alone can't distinguish an overlap from a gap of the same size.

mod corners;
mod junction;
mod noise;
mod sections;
mod tips;

use super::{layer, plan};
use crate::fixtures::{point, rectangle};
use i_overlay::core::{fill_rule::FillRule, overlay::Overlay, overlay_rule::OverlayRule};
use i_overlay::i_float::int::angle::Angle;
use i_overlay::i_float::int::point::IntPoint;
use i_overlay::i_shape::int::shape::{IntShape, IntShapes};
use i_overlay::mesh::int::style::{IntLineJoin, IntStrokeStyle};
use num_traits::ToPrimitive;
use slicer_engine::{Extrusion, Microns, Path, Point, Region, WallLayer, WallSettings};

fn contour(points: &[Point]) -> Vec<IntPoint<i32>> {
    points
        .iter()
        .map(|p| IntPoint::new(2 * p.x.0, 2 * p.y.0))
        .collect()
}
fn shape(r: &Region) -> IntShape<i32> {
    std::iter::once(&r.boundary)
        .chain(&r.holes)
        .map(|p| contour(p))
        .collect()
}
fn area(pieces: &IntShapes<i32>) -> f64 {
    pieces
        .iter()
        .flatten()
        .map(|p| {
            p.iter()
                .zip(p.iter().cycle().skip(1))
                .map(|(a, b)| f64::from(a.x) * f64::from(b.y) - f64::from(a.y) * f64::from(b.x))
                .sum::<f64>()
        })
        .sum::<f64>()
        / 8.
}
fn footprint(w: &Extrusion, output: &mut IntShapes<i32>) {
    let mut overlay = Overlay::new(0);
    let style = |width: Microns| {
        IntStrokeStyle::new(width.0 * 2).line_join(IntLineJoin::Miter(Angle::from_bits(1 << 29)))
    };
    if w.widths.iter().all(|&x| x == w.widths[0]) {
        output.extend(overlay.stroke(
            &contour(w.path.points()),
            &style(w.widths[0]),
            matches!(w.path, Path::Closed(_)),
        ));
    } else {
        // Each move has one width, not interpolated vertex widths.
        // Keep end caps flat and join consecutive moves at a shared
        // cross section. A round cap on each short chord would extend
        // well past the actual end of a taper.
        let mut pieces = Vec::new();
        let closed = matches!(w.path, Path::Closed(_));
        let points = w.path.points();
        let normal = |a: Point, b: Point| {
            let (x, y) = (f64::from(b.x.0 - a.x.0), f64::from(b.y.0 - a.y.0));
            let length = x.hypot(y).max(1.);
            (-y / length, x / length)
        };
        let corner = |i: usize, d: i32| {
            let n = points.len();
            let p = points[i % n];
            let before = normal(points[(i + n - 1) % n], p);
            let after = normal(p, points[(i + 1) % n]);
            let (x, y) = if !closed && i == 0 {
                after
            } else if !closed && i + 1 == n {
                before
            } else {
                let scale = (1. + before.0 * after.0 + before.1 * after.1).max(0.5);
                ((before.0 + after.0) / scale, (before.1 + after.1) / scale)
            };
            IntPoint::new(
                2 * p.x.0 + (x * f64::from(d)).round().to_i32().unwrap(),
                2 * p.y.0 + (y * f64::from(d)).round().to_i32().unwrap(),
            )
        };
        for (i, width) in w.widths.iter().enumerate() {
            let d = width.0;
            pieces.push(vec![vec![
                corner(i, -d),
                corner(i + 1, -d),
                corner(i + 1, d),
                corner(i, d),
            ]]);
        }
        output.extend(Overlay::from_subj(&pieces).overlay(OverlayRule::Subject, FillRule::NonZero));
    }
}

#[test]
fn alternating_widths_leave_distinct_footprints() {
    let sweep = |widths: [i32; 4]| {
        let mut shape = vec![];
        footprint(
            &Extrusion {
                role: slicer_engine::Role::OuterWall,
                path: Path::Closed(rectangle(0, 0, 5000).to_vec()),
                widths: widths.map(Microns).to_vec(),
            },
            &mut shape,
        );
        shape
    };
    let a = sweep([340, 660, 340, 660]);
    let b = sweep([660, 340, 660, 340]);
    let changed =
        Overlay::from_subj_and_clip(&a, &b).overlay(OverlayRule::Difference, FillRule::NonZero);
    assert!(area(&changed) > 2_000_000.);
}

#[derive(Debug, Default)]
struct Balance {
    material: f64,
    gap: f64,
    overlap: f64,
    spill: f64,
}
fn measure(source: &Region, l: &WallLayer) -> Balance {
    let source = vec![shape(source)];
    let target = area(&source);
    let mut swept = l.interior.iter().map(shape).collect::<Vec<_>>();
    let mut material = area(&swept);
    for w in l.walls.iter() {
        footprint(w, &mut swept);
        material += w
            .segments()
            .map(|(a, b, width)| {
                f64::from(a.x.0 - b.x.0).hypot(f64::from(a.y.0 - b.y.0)) * f64::from(width.0)
            })
            .sum::<f64>();
    }
    let union = Overlay::from_subj(&swept).overlay(OverlayRule::Subject, FillRule::NonZero);
    let inside = Overlay::from_subj_and_clip(&union, &source)
        .overlay(OverlayRule::Intersect, FillRule::NonZero);
    let deposited = area(&swept).max(material);
    Balance {
        material: material / target,
        gap: 1. - area(&inside) / target,
        overlap: (deposited - area(&union)) / target,
        spill: (area(&union) - area(&inside)) / target,
    }
}

fn polar(r: i32, n: i32) -> Vec<Point> {
    (0..n)
        .map(|i| {
            let a = f64::from(i) * std::f64::consts::TAU / f64::from(n);
            point(
                (f64::from(r) * a.cos()).round().to_i32().unwrap(),
                (f64::from(r) * a.sin()).round().to_i32().unwrap(),
            )
        })
        .collect()
}
fn tube(boundary: Vec<Point>, mut hole: Vec<Point>) -> Region {
    hole.reverse();
    Region {
        boundary,
        holes: vec![hole],
    }
}
fn cases(t: i32) -> [Region; 3] {
    let rib = Region {
        boundary: vec![point(0, 0), point(80_000, 0), point(80_000, t), point(0, t)],
        holes: vec![],
    };
    [
        rib,
        tube(
            rectangle(0, 0, 40_000).to_vec(),
            rectangle(t, t, 40_000 - 2 * t).to_vec(),
        ),
        tube(polar(20_000, 360), polar(20_000 - t, 360)),
    ]
}

fn rotate(s: &Region, angle: f64) -> Region {
    let (sin, cos) = angle.to_radians().sin_cos();
    let turn = |ring: &Vec<Point>| {
        ring.iter()
            .map(|p| {
                let (x, y) = (f64::from(p.x.0), f64::from(p.y.0));
                point(
                    (x * cos - y * sin).round().to_i32().unwrap(),
                    (x * sin + y * cos).round().to_i32().unwrap(),
                )
            })
            .collect()
    };
    Region {
        boundary: turn(&s.boundary),
        holes: s.holes.iter().map(turn).collect(),
    }
}

fn verify(shape: &Region, count: u8, t: i32) -> Balance {
    let settings = WallSettings::try_new(Microns(400), Microns(420), count).unwrap();
    let input = [layer(vec![rotate(shape, 0.)])];
    let result = plan(&input, settings).unwrap();
    assert!(
        result.details.is_empty(),
        "t={t}, count={count}: {:?}",
        result.details.first()
    );
    let l = &result.layers[0];
    let b = measure(shape, l);
    assert!(
        (0.97..=1.03).contains(&b.material)
            && b.gap <= 0.03
            && b.overlap <= 0.03
            && b.spill <= 0.03,
        "t={t}, count={count}, {} paths: {b:?}",
        l.walls.len()
    );
    assert!(
        l.walls
            .iter()
            .flat_map(|w| &w.widths)
            .all(|w| (340..680).contains(&w.0))
    );
    if !shape.holes.is_empty() {
        let n = match t {
            ..=679 => 1,
            680..=1049 => 2,
            1050..=1469 => 3,
            1470..=1889 => 4,
            1890..=2309 => 5,
            2310..=2729 => 6,
            _ => 7,
        };
        assert_eq!(
            l.walls.len(),
            n.min(2 * usize::from(count)),
            "t={t} count={count}"
        );
        assert!(l.walls.iter().all(|w| matches!(w.path, Path::Closed(_))));
    }
    assert_eq!(
        !l.interior.is_empty(),
        t >= i32::from(count) * 840 + 340,
        "t={t} count={count}"
    );
    b
}

#[test]
fn constant_bands_have_neither_gaps_nor_duplicate_material() {
    for count in 1..=4 {
        for (i, name) in ["rib", "square", "round"].into_iter().enumerate() {
            let mut min = 1.0_f64;
            let mut max = 1.0_f64;
            let mut gap = 0.0_f64;
            let mut overlap = 0.0_f64;
            for (t, angle) in (350..=3000).step_by(50).flat_map(|t| [(t, 0.), (t, 17.)]) {
                let models = cases(t);
                let b = verify(&rotate(&models[i], angle), count, t);
                min = min.min(b.material);
                max = max.max(b.material);
                gap = gap.max(b.gap);
                overlap = overlap.max(b.overlap);
            }
            eprintln!(
                "{name} ×{count}: material {:.3}–{:.3}% gap {:.3}% overlap {:.3}%",
                100. * min,
                100. * max,
                100. * gap,
                100. * overlap
            );
        }
    }
}

#[test]
fn a_rib_joins_the_printable_interior_of_a_block() {
    let part = Region {
        boundary: vec![
            point(0, 0),
            point(10_000, 0),
            point(10_000, 4350),
            point(40_000, 4350),
            point(40_000, 5650),
            point(10_000, 5650),
            point(10_000, 10_000),
            point(0, 10_000),
        ],
        holes: vec![],
    };
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let result = plan(&[layer(vec![rotate(&part, 0.)])], settings).unwrap();
    let l = &result.layers[0];
    assert!(result.details.is_empty());
    assert_eq!(l.interior.len(), 1);
    let b = measure(&part, l);
    sections::rib_join(l);
    sections::check(l, 10_005..39_000, |_| (4350., 5650.));
    eprintln!("rib on block: {b:?}");
    assert!(b.gap < 0.01 && b.overlap < 0.01 && b.spill < 0.01, "{b:?}");
}

#[test]
fn a_minimum_line_of_fill_is_left_between_two_pairs_of_walls() {
    for t in [2019, 2020, 2021] {
        let [rib, square, _] = cases(t);
        for shape in [rib, square] {
            verify(&shape, 2, t);
        }
    }
}

#[test]
fn a_taper_crosses_all_counts_and_opens_into_fill() {
    let part = Region {
        boundary: vec![
            point(0, 0),
            point(100_000, 0),
            point(100_000, 3000),
            point(0, 350),
        ],
        holes: vec![],
    };
    for count in 1..=4 {
        let settings = WallSettings::try_new(Microns(400), Microns(420), count).unwrap();
        let result = plan(&[layer(vec![rotate(&part, 0.)])], settings).unwrap();
        let l = &result.layers[0];
        let b = measure(&part, l);
        assert!(
            l.walls
                .iter()
                .flat_map(|w| &w.widths)
                .all(|w| (340..680).contains(&w.0))
        );
        assert!((0.97..=1.03).contains(&b.material));
        sections::check(l, 400..99_700, |x| (0., 350. + 0.0265 * x));
        assert!(result.details.is_empty(), "{:?}", result.details);
        assert!(
            b.gap < 0.03 && b.overlap < 0.03 && b.spill < 0.03,
            "count={count} {b:?}"
        );
        eprintln!("taper ×{count}: {b:?}");
    }
}

#[test]
fn impossible_custom_width_has_a_warning_instead_of_exceeding_the_limit() {
    let settings = WallSettings::try_new(Microns(2000), Microns(4000), 1)
        .unwrap()
        .with_thresholds(Microns(250), Microns(4000))
        .unwrap();
    let part = cases(5000);
    let result = plan(&[layer(vec![rotate(&part[0], 0.)])], settings).unwrap();
    assert_eq!(
        result.details[0].change,
        slicer_engine::DetailChange::Incomplete
    );
    assert!(
        result.layers[0]
            .walls
            .iter()
            .flat_map(|w| &w.widths)
            .all(|w| w.0 == 4000)
    );
}
