mod coverage;
mod details;
mod sizes;
mod thickness;
mod varied;

use std::ops::ControlFlow;

use slicer_engine::{
    Detail, DetailChange, Level, Microns, Path, Point, Progress, Region, Role, Section, WallError,
    WallPlan, WallSettings, WallSettingsError, walls,
};

use super::fixtures::{block, point, rectangle, square_tube};
use super::{HEIGHTS, run, slice};

fn settings() -> WallSettings {
    WallSettings::try_new(Microns(400), Microns(400), 2).unwrap()
}

fn plan(input: &[Section], options: WallSettings) -> Result<WallPlan, WallError> {
    run(walls(input, options, async |_| ControlFlow::Continue(())))
}

fn rib(x: i32, y: i32, width: i32) -> Region {
    Region {
        boundary: vec![
            point(x, y),
            point(x + 5000, y),
            point(x + 5000, y + width),
            point(x, y + width),
        ],
        holes: Vec::new(),
    }
}

fn layer(regions: Vec<Region>) -> Section {
    Section {
        bottom: Microns(0),
        top: Microns(200),
        regions,
        warnings: Vec::new(),
    }
}

#[test]
fn wall_centres_preserve_outside_and_hole_sizes_and_leave_an_interior() {
    let input = slice(&square_tube(), HEIGHTS).unwrap();
    let result = plan(&input, settings()).unwrap();
    assert!(result.details.is_empty());
    assert_eq!(result.layers.len(), 5);
    for layer in result.layers {
        assert_eq!(layer.walls.len(), 4);
        for (line, (role, low, high)) in layer.walls.iter().zip([
            (Role::OuterWall, 200, 19_800),
            (Role::OuterWall, 4800, 15_200),
            (Role::InnerWall, 600, 19_400),
            (Role::InnerWall, 4400, 15_600),
        ]) {
            assert!(matches!(line.path, Path::Closed(_)));
            assert_eq!(line.role, role);
            assert_eq!(line.widths, [Microns(400); 4]);
            assert_eq!(line.path.points().first(), Some(&point(low, low)));
            assert!(line.path.points().contains(&point(high, high)));
        }
        assert_eq!(layer.interior.len(), 1);
        assert_eq!(layer.interior[0].boundary, rectangle(800, 800, 18_400));
        assert_eq!(layer.interior[0].holes[0][0], point(4200, 4200));
    }
}

#[test]
fn thresholds_are_inclusive_and_only_adjustments_are_reported() {
    let input = layer(vec![
        rib(0, 0, 99),
        rib(0, 1000, 100),
        rib(0, 2000, 150),
        rib(0, 3000, 339),
        rib(0, 4000, 340),
        rib(0, 5000, 550),
    ]);
    let result = plan(&[input], settings()).unwrap();
    let layer = &result.layers[0];
    assert!(layer.interior.is_empty());
    let mut widths: Vec<_> = layer
        .walls
        .iter()
        .map(|wall| {
            assert!(matches!(wall.path, Path::Open(_)));
            wall.widths[0].0
        })
        .collect();
    widths.sort_unstable();
    assert_eq!(widths, [340, 340, 340, 340, 550]);
    assert_eq!(result.details.len(), 4);
    assert_eq!(result.details[0].level(), Level::Warning);
    assert_eq!(result.details[0].change, DetailChange::BelowMinimum);
    assert_eq!(result.details[0].at, point(0, 0));
    for (item, y) in result.details[1..].iter().zip([1000, 2000, 3000]) {
        assert_eq!(item.change, DetailChange::Widened);
        assert_eq!(item.level(), Level::Note);
        assert_eq!(item.at, point(0, y));
    }
}

#[test]
fn a_tall_rib_is_one_note_and_a_separate_skipped_detail_is_one_warning() {
    let mut mesh = block(0, 0, 5000, 20_000);
    let mut narrow = block(10_000, 0, 5000, 20_000);
    let mut tiny = block(20_000, 0, 5000, 20_000);
    for (part, width) in [(&mut narrow, 150), (&mut tiny, 80)] {
        for vertex in part.iter_mut().flat_map(|triangle| &mut triangle.0) {
            if vertex.xy.y.0 == 5000 {
                vertex.xy.y = Microns(width);
            }
        }
    }
    mesh.extend(narrow);
    mesh.extend(tiny);
    let input = slice(&mesh, HEIGHTS).unwrap();
    let result = plan(&input, settings()).unwrap();
    assert_eq!(
        result.details,
        [
            Detail {
                change: DetailChange::BelowMinimum,
                at: point(20_000, 0),
                first_layer: 1,
                last_layer: 100
            },
            Detail {
                change: DetailChange::Widened,
                at: point(10_000, 0),
                first_layer: 1,
                last_layer: 100
            },
        ]
    );
    for layer in result.layers {
        let rib = layer.walls.last().unwrap();
        assert_eq!(rib.widths, [Microns(340)]);
        assert_eq!(rib.path.points().len(), 2);
        assert!(rib.path.points().iter().all(|p| p.y.0.abs_diff(75) <= 1));
    }
}

#[test]
fn competing_ribs_never_merge_and_input_order_does_not_choose_the_winner() {
    let mut sections = [layer(vec![rib(0, 0, 150), rib(0, 300, 150)])];
    let result = plan(&sections, settings()).unwrap();
    assert_eq!(result.layers[0].walls.len(), 1);
    assert_eq!(result.details[0].change, DetailChange::Widened);
    assert_eq!(
        result.details[1].change,
        DetailChange::InsufficientClearance
    );
    assert_eq!(result.details[1].level(), Level::Warning);
    assert_eq!(result.details[1].at, point(0, 300));
    sections[0].regions.reverse();
    assert_eq!(plan(&sections, settings()).unwrap(), result);
}

#[test]
fn a_hollow_thin_wall_widens_outwards_keeping_the_opening_clear() {
    let mut hole = rectangle(150, 150, 4700);
    hole.reverse();
    let annulus = Region {
        boundary: rectangle(0, 0, 5000).to_vec(),
        holes: vec![hole.to_vec()],
    };
    let result = plan(&[layer(vec![annulus])], settings()).unwrap();
    assert_eq!(result.details[0].change, DetailChange::Widened);
    let line = &result.layers[0].walls[0];
    assert_eq!(line.path, Path::Closed(rectangle(-22, -22, 5044).to_vec()));
    assert_eq!(line.widths, [Microns(340); 4]);
}

#[test]
fn a_thin_extension_of_a_wider_part_survives() {
    let mut body = rib(0, 0, 5000);
    body.boundary.splice(
        2..2,
        [
            point(5000, 2000),
            point(9000, 2000),
            point(9000, 2150),
            point(5000, 2150),
        ],
    );
    let result = plan(&[layer(vec![body])], settings()).unwrap();
    assert_eq!(result.layers[0].walls.len(), 3);
    assert_eq!(result.details.len(), 1);
    assert_eq!(result.details[0].at, point(5000, 2000));
    assert_eq!(result.details[0].change, DetailChange::Widened);
}

#[test]
fn bent_rib_follows_the_corner_instead_of_crossing_empty_space() {
    let elbow = Region {
        boundary: vec![
            point(0, 0),
            point(5000, 0),
            point(5000, 150),
            point(150, 150),
            point(150, 5000),
            point(0, 5000),
        ],
        holes: vec![],
    };
    let result = plan(&[layer(vec![elbow])], settings()).unwrap();
    let centres = result.layers[0].walls[0].path.points();
    assert_eq!(centres.len(), 3);
    assert!(centres[1].x.0.abs_diff(75) <= 1 && centres[1].y.0.abs_diff(75) <= 1);
}

#[test]
fn clearance_omits_a_widening_that_would_touch_a_full_wall() {
    let result = plan(
        &[layer(vec![rib(0, 0, 150), rib(0, 200, 5000)])],
        settings(),
    )
    .unwrap();
    assert_eq!(result.layers[0].walls.len(), 2);
    assert_eq!(
        result.details[0].change,
        DetailChange::InsufficientClearance
    );
}

#[test]
fn matching_two_line_width_gets_two_opposite_sides_without_another_pass() {
    let result = plan(&[layer(vec![rib(0, 0, 800)])], settings()).unwrap();
    assert_eq!(result.layers[0].walls.len(), 1);
    assert_eq!(
        result.layers[0].walls[0].path.points(),
        [
            point(200, 200),
            point(4800, 200),
            point(4800, 600),
            point(200, 600)
        ]
    );
    assert!(result.layers[0].interior.is_empty());
}

#[test]
fn custom_thresholds_and_invalid_inputs_are_explicit() {
    for (nozzle, width, count, error) in [
        (0, 400, 1, WallSettingsError::Nozzle),
        (400, 10, 2, WallSettingsError::Widths),
        (400, 400, 0, WallSettingsError::Count),
    ] {
        assert_eq!(
            WallSettings::try_new(Microns(nozzle), Microns(width), count),
            Err(error)
        );
    }
    let custom = settings()
        .with_thresholds(Microns(200), Microns(300))
        .unwrap();
    assert_eq!(
        plan(&[layer(vec![rib(0, 0, 150)])], custom),
        Err(WallError::Empty)
    );
    let bad = Region {
        boundary: vec![
            Point {
                x: Microns(i32::MAX),
                y: Microns(0)
            };
            3
        ],
        holes: vec![],
    };
    assert_eq!(
        plan(&[layer(vec![bad])], custom),
        Err(WallError::InvalidSection(1))
    );
}

#[test]
fn cancelling_during_walls_allows_a_fresh_plan() {
    let input = slice(&block(0, 0, 5000, 400), HEIGHTS).unwrap();
    let cancelled = run(walls(&input, settings(), async |progress| {
        if progress == (Progress::Layers { done: 1, total: 2 }) {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }));
    assert_eq!(cancelled, Err(WallError::Cancelled));
    let result = plan(&input, settings()).unwrap();
    assert_eq!(result.layers[1].walls.len(), 2);
    assert_eq!(result.layers[1].top, Microns(400));
}

#[test]
fn a_round_hole_and_outside_keep_their_diameters_without_phantom_details() {
    let ring = |r: i32| {
        (0..128)
            .map(|i| super::fixtures::radial(point(0, 0), r, i, 128))
            .collect::<Vec<_>>()
    };
    let mut hole = ring(5000);
    hole.reverse();
    let region = Region {
        boundary: ring(15_000),
        holes: vec![hole],
    };
    let result = plan(&[layer(vec![region])], settings()).unwrap();
    let paths = &result.layers[0].walls;
    assert_eq!(paths.len(), 4);
    assert!(
        result.details.is_empty(),
        "{} unexpected details",
        result.details.len()
    );
    for (path, expected) in paths.iter().zip([29_600, 10_400, 28_800, 11_200]) {
        let x = path.path.points().iter().map(|p| p.x.0);
        let width = x.clone().max().unwrap() - x.min().unwrap();
        assert!(
            width.abs_diff(expected) <= 50,
            "diameter {width}, expected {expected}"
        );
    }
}

#[test]
fn a_thin_curved_tube_has_one_closed_line_outside_its_hole() {
    let ring = |radius| {
        (0..96)
            .map(|i| super::fixtures::radial(point(0, 0), radius, i, 96))
            .collect::<Vec<_>>()
    };
    let mut hole = ring(5000);
    hole.reverse();
    let region = Region {
        boundary: ring(5150),
        holes: vec![hole],
    };
    let result = plan(&[layer(vec![region])], settings()).unwrap();
    assert_eq!(result.layers[0].walls.len(), 1);
    let line = &result.layers[0].walls[0];
    assert_eq!(line.widths, vec![Microns(340); line.path.points().len()]);
    assert!(matches!(line.path, Path::Closed(_)));
    let left = line.path.points().iter().map(|p| p.x.0).min().unwrap();
    assert!(left.abs_diff(-5170) <= 10);
    assert_eq!(result.details[0].change, DetailChange::Widened);
}

#[test]
fn rotated_ribs_get_one_centred_line_along_their_length() {
    // Rotate by a 3-4-5 triangle without rounding any input coordinates.
    let mut diagonal = rib(0, 0, 150);
    for p in &mut diagonal.boundary {
        *p = point((3 * p.x.0 - 4 * p.y.0) / 5, (4 * p.x.0 + 3 * p.y.0) / 5);
    }
    let result = plan(&[layer(vec![diagonal])], settings()).unwrap();
    let line = &result.layers[0].walls[0];
    assert_eq!(line.widths, [Microns(340)]);
    let centres = line.path.points();
    for p in centres {
        assert!((3 * p.y.0 - 4 * p.x.0 - 375).abs() < 10);
    }
    assert!(centres[0].x.0.abs_diff(centres[1].x.0) > 2850);
}

#[test]
fn an_interruption_starts_a_new_group_for_the_same_detail() {
    let layers = [
        layer(vec![rib(0, 0, 120)]),
        layer(vec![]),
        layer(vec![rib(0, 0, 110)]),
    ];
    let result = plan(&layers, settings()).unwrap();
    assert_eq!(result.details.len(), 2);
    assert_eq!(result.details[0].last_layer, 1);
    assert_eq!(result.details[1].first_layer, 3);
}

#[test]
fn a_relaxed_width_threshold_can_keep_a_thin_rib_at_its_original_width() {
    let custom = settings()
        .with_thresholds(Microns(80), Microns(140))
        .unwrap();
    let result = plan(&[layer(vec![rib(0, 0, 150)])], custom).unwrap();
    assert_eq!(result.layers[0].walls[0].widths, [Microns(150)]);
    assert!(result.details.is_empty());
}

#[test]
fn a_sloping_rib_needs_one_note_not_one_per_layer() {
    let sections = [
        layer(vec![rib(0, 0, 150)]),
        layer(vec![rib(20, 40, 150)]),
        layer(vec![rib(40, 80, 150)]),
    ];
    let result = plan(&sections, settings()).unwrap();
    assert_eq!(
        result.details,
        [Detail {
            first_layer: 1,
            last_layer: 3,
            change: DetailChange::Widened,
            at: point(0, 0)
        }]
    );
}

#[test]
fn a_single_widened_dot_has_a_nonzero_stroke() {
    let dot = Region {
        boundary: rectangle(0, 0, 150).to_vec(),
        holes: vec![],
    };
    let result = plan(&[layer(vec![dot])], settings()).unwrap();
    let bead = &result.layers[0].walls[0];
    assert_eq!(bead.widths, [Microns(340)]);
    assert_eq!(bead.path.points().len(), 2);
    assert_ne!(bead.path.points()[0], bead.path.points()[1]);
    assert_eq!(result.details[0].change, DetailChange::Widened);
}

#[test]
fn wall_step_refuses_excessive_layers_or_points_from_a_replacement_step() {
    let lots: Vec<_> = (0..10_001).map(|_| layer(vec![])).collect();
    assert_eq!(plan(&lots, settings()), Err(WallError::Limit));
    let huge = Region {
        boundary: vec![point(0, 0); 65_537],
        holes: vec![],
    };
    assert_eq!(
        plan(&[layer(vec![huge])], settings()),
        Err(WallError::Limit)
    );
}

#[test]
fn one_layer_of_the_dial_plate_still_has_a_wall_for_every_part() {
    let mut mesh = super::fixtures::dial_plate();
    for vertex in mesh.iter_mut().flat_map(|triangle| &mut triangle.0) {
        vertex.z.0 /= 40;
    }
    let input = slice(&mesh, HEIGHTS).unwrap();
    let result = plan(&input, settings()).unwrap();
    let outer = result.layers[0]
        .walls
        .iter()
        .filter(|e| matches!(e.path, Path::Closed(_)) && e.role == Role::OuterWall)
        .count();
    assert_eq!(outer, 100);
    assert_eq!(result.layers[0].interior.len(), 100);
}

#[test]
fn a_single_crowded_layer_can_be_cancelled_before_it_finishes() {
    let regions = (0..100).map(|i| rib(i * 6000, 0, 150)).collect();
    let mut started = false;
    let result = run(walls(&[layer(regions)], settings(), async |progress| {
        assert_eq!(progress, Progress::Layers { done: 0, total: 1 });
        if std::mem::replace(&mut started, true) {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }));
    assert_eq!(result, Err(WallError::Cancelled));
}
