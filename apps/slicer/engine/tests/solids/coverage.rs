//! Check where solid lines landed, not only the amount requested.

use super::{area, material, place, plan, point, settings, square, stack};
use i_overlay::{
    core::{fill_rule::FillRule, overlay::Overlay, overlay_rule::OverlayRule},
    i_float::int::{angle::Angle, point::IntPoint},
    i_shape::int::shape::{IntShape, IntShapes},
    mesh::int::{
        arc::ArcOptions,
        style::{IntLineJoin, IntStrokeStyle},
    },
};
use num_traits::ToPrimitive;
use slicer_engine::{Path, Point, Region, Section, SolidLayer};

fn ring(points: &[Point]) -> Vec<IntPoint> {
    points.iter().map(|p| IntPoint::new(p.x.0, p.y.0)).collect()
}
fn shapes(regions: &[Region]) -> IntShapes<i32> {
    regions
        .iter()
        .map(|r| {
            std::iter::once(&r.boundary)
                .chain(&r.holes)
                .map(|p| ring(p))
                .collect::<IntShape<i32>>()
        })
        .collect()
}
fn size(shapes: &IntShapes<i32>) -> f64 {
    shapes
        .iter()
        .flatten()
        .map(|r| {
            r.iter()
                .zip(r.iter().cycle().skip(1))
                .map(|(a, b)| f64::from(a.x) * f64::from(b.y) - f64::from(a.y) * f64::from(b.x))
                .sum::<f64>()
                / 2.
        })
        .sum()
}
fn swept(layer: &SolidLayer) -> IntShapes<i32> {
    let mut overlay = Overlay::new(0);
    let mut all = Vec::new();
    for line in &layer.lines {
        let style = |w| {
            IntStrokeStyle::new(w).line_join(IntLineJoin::Round(ArcOptions {
                max_step: Angle::from_bits(1 << 27),
                ..ArcOptions::default()
            }))
        };
        if line.widths.iter().all(|&w| w == line.widths[0]) {
            all.extend(overlay.stroke(
                &ring(line.path.points()),
                &style(line.widths[0].0),
                matches!(line.path, Path::Closed(_)),
            ));
        } else {
            for (a, b, w) in line.segments() {
                all.extend(overlay.stroke(&ring(&[a, b]), &style(w.0), false));
            }
        }
    }
    all
}

fn disc(radius: i32) -> Region {
    let boundary = (0..180)
        .map(|i| {
            let (s, c) = (f64::from(i) * std::f64::consts::TAU / 180.).sin_cos();
            point(
                (c * f64::from(radius)).round().to_i32().unwrap(),
                (s * f64::from(radius)).round().to_i32().unwrap(),
            )
        })
        .collect();
    Region {
        boundary,
        holes: vec![],
    }
}

fn measure(label: &str, input: &[Section], analytic: impl Fn(usize) -> f64) -> f64 {
    let options = settings(4, 0);
    let walls = place(input, options);
    let layers = plan(input, options);
    let mut extra = 0.;
    let mut peak = [0.0_f64; 4];
    for (i, l) in layers.iter().enumerate() {
        let a = analytic(i);
        let dense = area(&l.solid);
        let volume = material(&walls[i].walls) + material(&l.lines) + area(&l.interior);
        peak[0] = peak[0].max((volume / a - 1.).abs());
        if dense == 0. {
            assert!(l.lines.is_empty());
            continue;
        }
        let prints = swept(l);
        let union = Overlay::from_subj(&prints).overlay(OverlayRule::Subject, FillRule::NonZero);
        let gap = Overlay::from_subj_and_clip(&shapes(&l.solid), &union)
            .overlay(OverlayRule::Difference, FillRule::NonZero);
        let missing = size(&gap);
        let duplicate = size(&prints) - size(&union);
        assert!(
            missing < 0.03 * dense,
            "{label} layer {i}: {missing} of {dense} uncovered"
        );
        peak[1] = peak[1].max(missing / dense);
        peak[2] = peak[2].max(duplicate / dense);
        peak[3] = peak[3].max((material(&l.lines) / dense - 1.).abs());
        // A vertical column needs top backing if it exits the model
        // in the next four planes. The fixtures shrink monotonically.
        let baseline = if let Some(above) = input.get(i + 4) {
            let sparse =
                Overlay::from_subj_and_clip(&shapes(&walls[i].interior), &shapes(&above.regions))
                    .overlay(OverlayRule::Intersect, FillRule::NonZero);
            area(&walls[i].interior) - size(&sparse)
        } else {
            area(&walls[i].interior)
        };
        extra += (dense - baseline) * f64::from(l.top.0 - l.bottom.0) / 1e9;
    }
    assert!(
        peak[0] < 0.03 && peak[1] < 0.03 && peak[2] < 0.03 && peak[3] < 0.03,
        "{label}: {peak:?}"
    );
    extra
}

#[test]
fn dome_and_near_vertical_steps_have_backing_but_a_straight_wall_gets_none() {
    let radius = |i: usize| {
        let z = 90000. + 200. * i.to_f64().unwrap();
        (100000_f64.powi(2) - z * z).sqrt()
    };
    let dome = stack((0..50).map(|i| vec![disc(radius(i).round().to_i32().unwrap())]));
    let extra = measure("dome", &dome, |i| std::f64::consts::PI * radius(i).powi(2));
    assert!(extra > 0.);
    for step in [0, 20] {
        let edge = |i: usize| 20000 - step * i32::try_from(i / 3).unwrap();
        let input = stack((0..24).map(|i| {
            let r = edge(i);
            vec![square(-r, -r, 2 * r)]
        }));
        let extra = measure(
            if step == 0 { "straight" } else { "stepped" },
            &input,
            |i| f64::from(2 * edge(i)).powi(2),
        );
        if step == 0 {
            assert_eq!(extra, 0.);
        } else {
            assert!(extra > 0.);
        }
    }
}
