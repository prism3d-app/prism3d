//! Measure the union of round-ended moves and the fill, not the amount
//! extruded. Duplicate lines elsewhere cannot compensate for a blunt tip.

use super::{
    Angle, FillRule, IntStrokeStyle, Microns, Overlay, OverlayRule, Point, Region, ToPrimitive,
    WallLayer, WallSettings, area, contour, layer, plan, point, rotate, shape,
};
use i_overlay::mesh::int::{arc::ArcOptions, style::IntLineCap};

fn missing(input: &Region, output: &WallLayer) -> f64 {
    let mut coverage = output.interior.iter().map(shape).collect::<Vec<_>>();
    let mut overlay = Overlay::new(0);
    let cap = IntLineCap::Round(ArcOptions {
        max_step: Angle::from_bits(1 << 26),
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

fn reach(tip: Point, output: &WallLayer) -> f64 {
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

fn check(source: &Region, tips: usize, degrees: f64) -> (f64, f64, usize) {
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let input = [layer(vec![rotate(source, degrees)])];
    let part = &input[0].regions[0];
    let result = plan(&input, settings).unwrap();
    let output = &result.layers[0];
    let unfilled = missing(part, output);
    let start = part
        .boundary
        .iter()
        .step_by(2)
        .take(tips)
        .map(|&p| reach(p, output))
        .fold(0., f64::max);
    eprintln!(
        "{tips} tips, {degrees}°: {unfilled:.3} mm² missing, worst start {start:.1} µm, {} paths, {:?}",
        output.walls.len(),
        result.details.first()
    );
    assert!(result.details.is_empty());
    assert!(
        output
            .walls
            .iter()
            .flat_map(|w| &w.widths)
            .all(|w| (340..=679).contains(&w.0))
    );
    (unfilled, start, output.walls.len())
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
        let boundary = (0..2 * n)
            .map(|i| {
                let (s, c) = (step * f64::from(i)).sin_cos();
                let r = if i % 2 == 0 { 20_000. } else { inner };
                point(
                    (r * c).round().to_i32().unwrap(),
                    (r * s).round().to_i32().unwrap(),
                )
            })
            .collect();
        let star = Region {
            boundary,
            holes: vec![],
        };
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
