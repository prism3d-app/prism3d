//! Material balance of the section, independent of the engine's polygon routines.

use super::{layer, plan};
use crate::fixtures::{point, rectangle};
use slicer_engine::{DetailChange, Microns, Path, Region, WallPlan, WallSettings};

fn polygon(points: &[(i32, i32)]) -> Region {
    Region {
        boundary: points.iter().map(|&(x, y)| point(x, y)).collect(),
        holes: vec![],
    }
}

fn frame(columns: i32, rows: i32, width: i32) -> Region {
    let x = columns * 5000 + width;
    let y = rows * 5000 + width;
    let mut frame = polygon(&[(0, 0), (x, 0), (x, y), (0, y)]);
    for i in 0..columns {
        for j in 0..rows {
            let mut hole = rectangle(i * 5000 + width, j * 5000 + width, 5000 - width);
            hole.reverse();
            frame.holes.push(hole.to_vec());
        }
    }
    frame
}

fn square_frame(width: i32) -> Region {
    let mut hole = rectangle(width, width, 10_000 - 2 * width);
    hole.reverse();
    Region {
        boundary: rectangle(0, 0, 10_000).to_vec(),
        holes: vec![hole.to_vec()],
    }
}

fn area(region: &Region) -> f64 {
    std::iter::once(&region.boundary)
        .chain(&region.holes)
        .map(|ring| {
            ring.iter()
                .zip(ring.iter().cycle().skip(1))
                .map(|(a, b)| {
                    f64::from(a.x.0) * f64::from(b.y.0) - f64::from(b.x.0) * f64::from(a.y.0)
                })
                .sum::<f64>()
                / 2.0
        })
        .sum()
}

fn length(path: &Path) -> f64 {
    let pts = path.points();
    let count = pts.len() - usize::from(matches!(path, Path::Open(_)));
    pts.iter()
        .zip(pts.iter().cycle().skip(1))
        .take(count)
        .map(|(a, b)| f64::from(b.x.0 - a.x.0).hypot(f64::from(b.y.0 - a.y.0)))
        .sum()
}

fn measure(name: &str, regions: Vec<Region>, omitted: f64) -> WallPlan {
    let area_mm = regions.iter().map(area).sum::<f64>() / 1e6;
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let result = plan(&[layer(regions)], settings).unwrap();
    let output = &result.layers[0];
    let bead = output
        .walls
        .iter()
        .map(|w| {
            let pts = w.path.points();
            let count = pts.len() - usize::from(matches!(w.path, Path::Open(_)));
            assert_eq!(w.widths.len(), count);
            (0..count)
                .map(|i| {
                    let (a, b) = (pts[i], pts[(i + 1) % pts.len()]);
                    f64::from(b.x.0 - a.x.0).hypot(f64::from(b.y.0 - a.y.0))
                        * f64::from(w.widths[i].0)
                })
                .sum::<f64>()
        })
        .sum::<f64>()
        / 1e6;
    let fill = output.interior.iter().map(area).sum::<f64>() / 1e6;
    let ratio = (bead + fill + omitted) / area_mm;
    eprintln!(
        "{name}: section {area_mm:.3}, bead {bead:.3}, interior {fill:.3}, omitted {omitted:.3} mm²; {:.2}%",
        ratio * 100.0
    );
    assert!((0.90..=1.10).contains(&ratio), "{name}: ratio {ratio}");
    if omitted == 0.0 {
        assert!(result.details.is_empty(), "{name}: {:?}", result.details);
    } else {
        assert_eq!(result.details.len(), 1);
        assert_eq!(result.details[0].change, DetailChange::BelowMinimum);
        assert_eq!(result.details[0].at, point(20_000, 0));
    }
    result
}

#[test]
fn all_four_arms_of_a_plus_receive_material() {
    let plus = polygon(&[
        (0, 4750),
        (4750, 4750),
        (4750, 0),
        (5250, 0),
        (5250, 4750),
        (10000, 4750),
        (10000, 5250),
        (5250, 5250),
        (5250, 10000),
        (4750, 10000),
        (4750, 5250),
        (0, 5250),
    ]);
    let result = measure("plus", vec![plus], 0.0);
    for tip in [
        point(250, 5000),
        point(9750, 5000),
        point(5000, 250),
        point(5000, 9750),
    ] {
        assert!(
            result.layers[0]
                .walls
                .iter()
                .flat_map(|line| line.path.points())
                .any(|p| p.x.0.abs_diff(tip.x.0) <= 60 && p.y.0.abs_diff(tip.y.0) <= 60)
        );
    }
}

#[test]
fn tee_keeps_both_the_stem_and_cross_bar() {
    measure(
        "T",
        vec![polygon(&[
            (0, 9500),
            (4750, 9500),
            (4750, 0),
            (5250, 0),
            (5250, 9500),
            (10000, 9500),
            (10000, 10000),
            (0, 10000),
        ])],
        0.0,
    );
}

#[test]
fn each_cell_of_a_grid_has_all_four_walls() {
    measure("frame", vec![square_frame(500)], 0.0);
    for (n, m, name) in [(2, 1, "divider"), (4, 4, "grid")] {
        let result = measure(name, vec![frame(n, m, 500)], 0.0);
        for (i, j) in (0..=n).flat_map(|i| (0..=m).map(move |j| (i, j))) {
            let x = 250 + i * 5000;
            let y = 250 + j * 5000;
            assert!(
                result.layers[0]
                    .walls
                    .iter()
                    .flat_map(|w| w.path.points())
                    .any(|p| { p.x.0.abs_diff(x) <= 150 && p.y.0.abs_diff(y) <= 150 }),
                "no junction near {x},{y}"
            );
        }
    }
}

#[test]
fn two_narrower_beads_fit_an_eight_tenths_wall() {
    let rib = polygon(&[(0, 0), (10_000, 0), (10_000, 800), (0, 800)]);
    let result = measure("0.8 rib", vec![rib], 0.0);
    assert!(
        result.layers[0]
            .walls
            .iter()
            .all(|w| w.widths == [Microns(400); 4])
    );
    let ring = measure("0.8 tube", vec![square_frame(800)], 0.0);
    assert_eq!(ring.layers[0].walls.len(), 2);
    assert!(
        ring.layers[0]
            .walls
            .iter()
            .all(|w| w.widths == [Microns(400); 4])
    );
}

#[test]
fn a_short_nonuniform_island_that_cannot_be_traced_gets_a_warning() {
    // A triangle has only adjacent sides, so there is no opposing pair
    // for a supported centre line.
    let tiny = polygon(&[(20_000, 0), (20_500, 0), (20_250, 500)]);
    let result = plan(
        &[layer(vec![super::rib(0, 0, 2000), tiny])],
        super::settings(),
    )
    .unwrap();
    assert_eq!(result.details.len(), 1);
    assert_eq!(result.details[0].at, point(20_000, 0));
    assert_eq!(result.details[0].change, DetailChange::Incomplete);
}

#[test]
fn an_ambiguous_triangle_gets_a_safe_inset_stroke_and_a_warning() {
    let triangle = polygon(&[(0, 0), (800, 0), (400, 800)]);
    let result = plan(&[layer(vec![triangle])], super::settings()).unwrap();
    assert_eq!(result.details[0].change, DetailChange::Incomplete);
    assert_eq!(result.layers[0].walls.len(), 1);
    let stroke = &result.layers[0].walls[0];
    assert_eq!(stroke.widths, [Microns(340)]);
    assert!(length(&stroke.path) >= 100.);
}

#[test]
fn local_width_changes_over_a_tapered_rib() {
    let tapered = polygon(&[(0, 0), (10000, 0), (10000, 600), (0, 400)]);
    let result = measure("taper", vec![tapered], 0.0);
    assert_eq!(result.layers[0].walls.len(), 1);
    let widths = result.layers[0].walls[0].widths.iter().map(|w| w.0);
    assert!(widths.clone().min().unwrap() <= 430);
    assert!(widths.max().unwrap() >= 570);
}

#[test]
fn widened_and_original_sections_of_one_rib_share_one_path() {
    let taper = || polygon(&[(0, 0), (10000, 0), (10000, 500), (0, 200)]);
    let result = plan(&[layer(vec![taper()])], super::settings()).unwrap();
    assert_eq!(result.details.len(), 1);
    assert_eq!(result.details[0].change, DetailChange::Widened);
    let lines = &result.layers[0].walls;
    assert_eq!(lines.len(), 1);
    let line = &lines[0];
    assert_eq!(line.segments().count() + 1, line.path.points().len());
    assert_eq!(line.widths[0], Microns(340));
    assert!(line.widths.last().unwrap().0 > 480);
    assert!(line.path.points()[0].x.0 < 200);

    // Only the widened end is unsafe when a neighbour is 40 µm away.
    let neighbour = super::rib(0, -540, 500);
    let limited = plan(&[layer(vec![neighbour, taper()])], super::settings()).unwrap();
    assert_eq!(
        limited.details[0].change,
        DetailChange::InsufficientClearance
    );
    assert_eq!(limited.layers[0].walls.len(), 2);
    let remaining = &limited.layers[0].walls[1];
    assert!(remaining.path.points()[0].x.0 > 4000);
    assert!(remaining.widths.last().unwrap().0 > 480);
}

#[test]
fn a_taper_below_the_threshold_starts_at_printable_material() {
    let taper = polygon(&[(0, 0), (10000, 0), (10000, 500), (0, 50)]);
    let result = plan(&[layer(vec![taper])], super::settings()).unwrap();
    assert_eq!(result.layers[0].walls.len(), 1);
    let stroke = &result.layers[0].walls[0];
    assert!(stroke.path.points()[0].x.0 > 1000);
    assert_eq!(stroke.widths[0], Microns(340));
    assert!(
        result
            .details
            .iter()
            .any(|d| d.change == DetailChange::BelowMinimum)
    );
}

#[test]
fn solid_rib_and_its_join_are_accounted_for() {
    let square = || polygon(&[(0, 0), (10_000, 0), (10_000, 10_000), (0, 10_000)]);
    measure("block", vec![square()], 0.0);
    let rib = polygon(&[(0, 0), (10_000, 0), (10_000, 500), (0, 500)]);
    measure("0.5 rib", vec![rib], 0.0);
    let body = polygon(&[
        (0, 0),
        (5000, 0),
        (5000, 2000),
        (10_000, 2000),
        (10_000, 2500),
        (5000, 2500),
        (5000, 5000),
        (0, 5000),
    ]);
    measure("rib on body", vec![body], 0.0);
    let omitted = polygon(&[(20_000, 0), (30_000, 0), (30_000, 90), (20_000, 90)]);
    measure("skipped rib", vec![square(), omitted], 0.9);
}

#[test]
fn thin_letter_keeps_all_its_strokes() {
    let letter = polygon(&[
        (0, 0),
        (6000, 0),
        (6000, 500),
        (500, 500),
        (500, 4750),
        (4500, 4750),
        (4500, 5250),
        (500, 5250),
        (500, 9500),
        (6000, 9500),
        (6000, 10_000),
        (0, 10_000),
    ]);
    measure("letter E", vec![letter], 0.0);
}

#[test]
fn sharp_corners_of_a_thick_part_are_not_separate_features() {
    let wedge = polygon(&[(0, 0), (20000, 0), (20000, 10_000)]);
    measure("wedge", vec![wedge], 0.0);
}

#[test]
fn honeycomb_keeps_inclined_walls_and_three_way_junctions() {
    let mut honeycomb = polygon(&[
        (0, -3464),
        (2750, -1876),
        (5500, -3464),
        (8500, -1732),
        (8500, 1732),
        (5750, 3320),
        (5750, 6495),
        (2750, 8227),
        (-250, 6495),
        (-250, 3320),
        (-3000, 1732),
        (-3000, -1732),
    ]);
    for (x, y) in [(0, 0), (5500, 0), (2750, 4763)] {
        let vertices = [
            (0, -2887),
            (-2500, -1443),
            (-2500, 1443),
            (0, 2887),
            (2500, 1443),
            (2500, -1443),
        ];
        honeycomb
            .holes
            .push(vertices.map(|(dx, dy)| point(x + dx, y + dy)).to_vec());
    }
    measure("honeycomb", vec![honeycomb], 0.0);
}

#[test]
fn a_taper_crossing_the_two_line_threshold_uses_both_counts() {
    let tapered = polygon(&[(0, 0), (12_000, 0), (12_000, 800), (0, 500)]);
    let result = measure("one-to-two taper", vec![tapered], 0.0);
    let lines = &result.layers[0].walls;
    assert_eq!(lines.len(), 3);
    let widths = lines.iter().flat_map(|w| &w.widths);
    assert!(widths.clone().any(|w| w.0 >= 500 && w.0 < 680));
    assert!(widths.clone().any(|w| w.0 >= 340 && w.0 < 400));
    assert!(widths.clone().all(|w| w.0 < 680));
}

#[test]
fn widening_a_tee_does_not_delete_its_stem_at_the_junction() {
    let tee = polygon(&[
        (0, 9850),
        (4925, 9850),
        (4925, 0),
        (5075, 0),
        (5075, 9850),
        (10000, 9850),
        (10000, 10000),
        (0, 10000),
    ]);
    let result = plan(&[layer(vec![tee])], super::settings()).unwrap();
    assert!(
        result
            .details
            .iter()
            .all(|d| d.change == DetailChange::Widened),
        "{:?}",
        result.details
    );
    let paths = &result.layers[0].walls;
    assert_eq!(paths.len(), 3);
    assert!(
        paths
            .iter()
            .flat_map(|w| &w.widths)
            .all(|&w| w == Microns(340))
    );
    let total = paths.iter().map(|line| length(&line.path)).sum::<f64>();
    assert!(total > 19_000.0, "only {total} µm of centre line");
}
