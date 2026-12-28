use std::ops::ControlFlow;

use slicer_engine::{
    Flow, LayerHeights, Limit, Microns, Path, Point, Progress, Region, Role, SkirtError,
    SkirtLayer, SkirtSettings, Vertex, skirt,
};

use super::fixtures::{block, dial_plate, point, rectangle, square_tube};
use super::{run, slice};

const HEIGHT: Microns = Microns(310);
const SETTINGS: SkirtSettings = SkirtSettings {
    width: Microns(401),
    gap: Microns(1600),
    loops: 3,
};

fn first_layer(mesh: &[slicer_engine::Triangle]) -> Vec<Region> {
    slice(
        mesh,
        LayerHeights {
            first: HEIGHT,
            subsequent: Microns(200),
        },
    )
    .unwrap()
    .remove(0)
    .regions
}

fn plan(footprint: &[Region], settings: SkirtSettings) -> Result<SkirtLayer, SkirtError> {
    run(skirt(footprint, HEIGHT, settings, async |_| {
        ControlFlow::Continue(())
    }))
}

fn bounds(points: &[Point]) -> [i32; 4] {
    [
        points.iter().map(|p| p.x.0).min().unwrap(),
        points.iter().map(|p| p.y.0).min().unwrap(),
        points.iter().map(|p| p.x.0).max().unwrap(),
        points.iter().map(|p| p.y.0).max().unwrap(),
    ]
}

#[test]
fn a_tube_has_only_exterior_circuits_with_the_requested_bead_gap_pitch_and_first_layer_flow() {
    let layer = plan(&first_layer(&square_tube()), SETTINGS).unwrap();
    assert_eq!(layer.top(), HEIGHT);
    assert_eq!(layer.lines.len(), 3);
    for (line, distance) in layer.lines.iter().zip([1807, 2208, 2609]) {
        assert_eq!(
            line.path,
            Path::Closed(rectangle(-distance, -distance, 20_000 + 2 * distance).to_vec())
        );
        assert_eq!(line.widths, [Microns(401); 4]);
        let edge_gap = f64::from(distance) - 401.0 / 2.0;
        assert!((1600.0..=1608.0).contains(&(edge_gap - f64::from(distance - 1807))));
    }
    let moves = layer.moves().collect::<Vec<_>>();
    assert_eq!(moves.len(), 12);
    assert!(
        moves.iter().all(|m| {
            m.role == Role::Skirt && m.width == Microns(401) && m.flow == Flow(124_310)
        })
    );
    assert_eq!(moves[3].to, moves[0].from);
}

#[test]
fn close_and_far_parts_share_one_envelope_independent_of_order_or_tessellation() {
    for separation in [250, 80_000] {
        let mut mesh = block(-5000, 0, 5000, 1000);
        mesh.extend(block(separation, 0, 5000, 1000));
        let mut footprint = first_layer(&mesh);
        assert_eq!(footprint.len(), 2);
        let skirt = plan(&footprint, SETTINGS).unwrap();
        assert_eq!(skirt.lines.len(), 3);
        for (line, d) in skirt.lines.iter().zip([1807, 2208, 2609]) {
            assert_eq!(
                line.path,
                Path::Closed(vec![
                    point(-5000 - d, -d),
                    point(separation + 5000 + d, -d),
                    point(separation + 5000 + d, 5000 + d),
                    point(-5000 - d, 5000 + d),
                ])
            );
        }
        footprint[0].boundary.insert(1, point(-2500, 0));
        footprint[0].boundary.rotate_left(2);
        footprint.reverse();
        assert_eq!(plan(&footprint, SETTINGS).unwrap(), skirt);
    }
}

fn segment_distance(p: Point, a: Point, b: Point) -> f64 {
    let dx = f64::from(b.x.0 - a.x.0);
    let dy = f64::from(b.y.0 - a.y.0);
    let x = f64::from(p.x.0 - a.x.0);
    let y = f64::from(p.y.0 - a.y.0);
    let t = ((x * dx + y * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
    (x - t * dx).hypot(y - t * dy)
}

fn clearance(vertices: &[Point], edges: &[Point]) -> f64 {
    vertices
        .iter()
        .flat_map(|p| {
            edges
                .iter()
                .zip(edges.iter().cycle().skip(1))
                .map(|(a, b)| segment_distance(*p, *a, *b))
        })
        .fold(f64::INFINITY, f64::min)
}

#[test]
fn a_slanted_concave_footprint_has_bead_clearance_without_following_the_notch() {
    let corners = [
        point(0, 0),
        point(12_000, 1600),
        point(1600, 5600),
        point(-2400, 3200),
    ];
    let mut boundary = corners.to_vec();
    boundary.insert(3, point(100, 1500));
    let footprint = Region {
        boundary,
        holes: vec![],
    };
    let layer = plan(&[footprint], SETTINGS).unwrap();
    let continuous = layer.lines[0].path.points();
    // Vertex-to-edge minima in both directions catch a clipped corner
    // approaching the model even if all centreline vertices look safely outside.
    let edge_gap = clearance(&corners, continuous).min(clearance(continuous, &corners)) - 200.5;
    assert!((1600.0..=1612.0).contains(&edge_gap), "{edge_gap}");
    let inner_to_outer = clearance(continuous, layer.lines[1].path.points());
    assert!(
        (399.0..=404.0).contains(&inner_to_outer),
        "{inner_to_outer}"
    );
    // This point is on the hull over the notch, not on the model's contour.
    assert!(clearance(&[point(-400, 4400)], continuous) >= 1800.);
}

#[test]
fn a_nearly_straight_bevel_keeps_the_requested_clearance_at_long_reach() {
    let outline = vec![
        point(-20_000, 0),
        point(0, -800),
        point(20_000, 0),
        point(20_000, 20_000),
        point(-20_000, 20_000),
    ];
    let footprint = Region {
        boundary: outline.clone(),
        holes: vec![],
    };
    let result = plan(
        &[footprint],
        SkirtSettings {
            gap: Microns(39_000),
            loops: 1,
            ..SETTINGS
        },
    )
    .unwrap();
    let path = result.lines[0].path.points();
    let edge_gap = clearance(&outline, path).min(clearance(path, &outline)) - 200.5;
    assert!((39_000.0..=39_050.0).contains(&edge_gap), "{edge_gap}");
}

#[test]
fn a_model_above_the_first_sampling_plane_does_not_create_a_skirt_on_the_bed() {
    let mut mesh = block(0, 0, 5000, 1000);
    for Vertex { z, .. } in mesh.iter_mut().flat_map(|tri| tri.0.iter_mut()) {
        z.0 += 500;
    }
    let footprint = first_layer(&mesh);
    assert!(footprint.is_empty());
    let layer = plan(&footprint, SETTINGS).unwrap();
    assert_eq!(layer.top(), HEIGHT);
    assert!(layer.lines.is_empty());
    assert_eq!(layer.moves().count(), 0);
}

#[test]
fn invalid_dimensions_and_settings_are_refused_before_offset_work() {
    for settings in [
        SkirtSettings {
            width: Microns(i32::MAX),
            ..SETTINGS
        },
        SkirtSettings {
            gap: Microns(0),
            ..SETTINGS
        },
        SkirtSettings {
            loops: 33,
            ..SETTINGS
        },
        SkirtSettings {
            gap: Microns(40_000),
            ..SETTINGS
        },
    ] {
        assert_eq!(plan(&[], settings), Err(SkirtError::InvalidSettings));
    }
    for height in [Microns(0), Microns(10_000_001)] {
        assert_eq!(
            run(skirt(&[], height, SETTINGS, async |_| {
                ControlFlow::Continue(())
            })),
            Err(SkirtError::InvalidHeight)
        );
    }
    let mut footprint = first_layer(&square_tube());
    footprint[0].boundary[1].x = Microns(i32::MIN);
    assert_eq!(
        plan(&footprint, SETTINGS),
        Err(SkirtError::InvalidFootprint)
    );
}

#[test]
fn an_excessive_footprint_or_offset_returns_no_paths_and_smaller_work_recovers() {
    let mut shape = Region {
        boundary: vec![point(0, 0); 65_537],
        holes: vec![],
    };
    assert_eq!(
        plan(std::slice::from_ref(&shape), SETTINGS),
        Err(SkirtError::Limit(Limit::Section))
    );
    shape.boundary = (-2500_i32..=2500).map(|i| point(3000 * i, i * i)).collect();
    assert_eq!(
        plan(std::slice::from_ref(&shape), SETTINGS),
        Err(SkirtError::Limit(Limit::Section))
    );
    shape.boundary = (-500_i32..=500).map(|i| point(5 * i, i * i)).collect();
    let long_reach = SkirtSettings {
        gap: Microns(38_000),
        ..SETTINGS
    };
    assert_eq!(
        plan(std::slice::from_ref(&shape), long_reach),
        Err(SkirtError::Limit(Limit::Section))
    );
    let recovered = plan(&[shape], SETTINGS).unwrap();
    assert_eq!(recovered.lines.len(), 3);
    assert!(recovered.lines[0].path.points().len() > 100);
}

#[test]
fn cancellation_between_circuits_or_before_return_discards_all_paths() {
    let footprint = first_layer(&square_tube());
    for stop in [Some(3), None] {
        let mut calls = 0;
        let interrupted = run(skirt(&footprint, HEIGHT, SETTINGS, async |progress| {
            calls += 1;
            if stop == Some(calls)
                || (stop.is_none() && progress == (Progress::Layers { done: 1, total: 1 }))
            {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        }));
        assert_eq!(interrupted, Err(SkirtError::Cancelled));
    }
    assert_eq!(plan(&footprint, SETTINGS).unwrap().moves().count(), 12);
}

#[test]
fn a_full_dial_plate_gets_one_closed_circuit_per_pass_not_one_per_island() {
    let sections = slice(
        &dial_plate(),
        LayerHeights {
            first: HEIGHT,
            subsequent: Microns(20_000),
        },
    )
    .unwrap();
    assert_eq!(sections.len(), 1);
    let footprint = &sections[0].regions;
    assert_eq!(footprint.len(), 100);
    let settings = SkirtSettings {
        loops: 32,
        ..SETTINGS
    };
    let result = plan(footprint, settings).unwrap();
    assert_eq!(result.lines.len(), 32);
    for (i, line) in result.lines.iter().enumerate() {
        assert!(matches!(line.path, Path::Closed(_)));
        let d = 401 * i32::try_from(i).unwrap();
        assert_eq!(
            bounds(line.path.points()),
            [436 - d, 436 - d, 239_564 + d, 239_564 + d]
        );
    }
}
