mod fixtures;
mod infill;
mod skirt;
mod solids;
mod support;
mod walls;

use std::ops::ControlFlow;
use std::task::{Context, Poll, Waker};

use fixtures::{
    block, dial_plate, point, rectangle, solid, square_tube, tall_column, textured_barrel, vertex,
};
use slicer_engine::{
    LayerHeights, Limit, Microns, Progress, Region, Section, SectionError, SectionWarning,
    Triangle, sections,
};

const HEIGHTS: LayerHeights = LayerHeights {
    first: Microns(200),
    subsequent: Microns(200),
};

fn run<T>(future: impl Future<Output = T>) -> T {
    let mut future = std::pin::pin!(future);
    match future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("the test checkpoint never waits"),
    }
}

fn slice(mesh: &[Triangle], heights: LayerHeights) -> Result<Vec<Section>, SectionError> {
    run(sections(mesh, heights, async |_| ControlFlow::Continue(())))
}

#[test]
fn first_and_later_sections_sample_their_own_midpoints() {
    let mesh = solid(rectangle(-1000, 0, 4000), rectangle(0, 1000, 2000), 1000);
    let heights = LayerHeights {
        first: Microns(400),
        subsequent: Microns(300),
    };
    let layers = slice(&mesh, heights).unwrap();
    assert_eq!(layers.len(), 3);
    for (layer, (bottom, top, inset)) in
        layers
            .iter()
            .zip([(0, 400, 200), (400, 700, 550), (700, 1000, 850)])
    {
        assert_eq!((layer.bottom, layer.top), (Microns(bottom), Microns(top)));
        assert_eq!(
            layer.regions,
            [Region {
                boundary: rectangle(-1000 + inset, inset, 4000 - 2 * inset).to_vec(),
                holes: vec![],
            }]
        );
    }
}

#[test]
fn half_micron_sampling_rounds_ties_toward_positive_infinity() {
    let mesh = solid(rectangle(-500, -500, 2000), rectangle(500, 500, 2000), 1000);
    let layers = slice(
        &mesh,
        LayerHeights {
            first: Microns(201),
            ..HEIGHTS
        },
    )
    .unwrap();
    assert_eq!(layers[0].regions[0].boundary, rectangle(-399, -399, 2000));
}

#[test]
fn upper_bound_is_exclusive_and_height_is_within_half_a_layer() {
    for (height, expected) in [(299, 200), (300, 200), (301, 400)] {
        let layers = slice(&block(0, 0, 1000, height), HEIGHTS).unwrap();
        assert_eq!(layers.last().unwrap().top, Microns(expected));
    }
}

#[test]
fn holes_are_clockwise_and_a_solid_inside_a_void_is_a_separate_island() {
    let mut mesh = square_tube();
    mesh.extend(block(6000, 6000, 2000, 1000));
    let layers = slice(&mesh, HEIGHTS).unwrap();
    let [a, b, c, d] = rectangle(5000, 5000, 10_000);
    let expected = [
        Region {
            boundary: rectangle(0, 0, 20_000).to_vec(),
            holes: vec![vec![a, d, c, b]],
        },
        Region {
            boundary: rectangle(6000, 6000, 2000).to_vec(),
            holes: vec![],
        },
    ];
    assert_eq!(layers.len(), 5);
    for layer in layers {
        assert_eq!(layer.regions, expected);
        assert!(layer.warnings.is_empty());
    }
}

#[test]
fn crossing_and_nested_solids_do_not_cancel_material() {
    let mut mesh = block(0, 0, 4000, 200);
    mesh.extend(block(100, 100, 800, 200));
    mesh.extend(block(2000, 2000, 4000, 200));
    let layers = slice(&mesh, HEIGHTS).unwrap();
    assert_eq!(
        layers[0].regions,
        [Region {
            boundary: vec![
                point(0, 0),
                point(4000, 0),
                point(4000, 2000),
                point(6000, 2000),
                point(6000, 6000),
                point(2000, 6000),
                point(2000, 4000),
                point(0, 4000),
            ],
            holes: vec![]
        }]
    );
}

#[test]
fn changing_face_order_and_start_vertices_preserves_every_section() {
    let mut mesh = square_tube();
    mesh.extend(block(-10_000, 0, 5000, 600));
    let expected = slice(&mesh, HEIGHTS).unwrap();
    assert_eq!(slice(&mesh, HEIGHTS).unwrap(), expected);
    mesh.reverse();
    for triangle in &mut mesh {
        triangle.0.rotate_left(1);
    }
    assert_eq!(slice(&mesh, HEIGHTS).unwrap(), expected);
}

fn cracked(gap: i32) -> Vec<Triangle> {
    let mut mesh = block(0, 0, 4000, 200);
    // Pull the first vertical face away from its neighbour at the origin.
    for triangle in &mut mesh[..2] {
        for vertex in &mut triangle.0 {
            if vertex.xy == point(0, 0) {
                vertex.xy = point(gap, 0);
            }
        }
    }
    mesh
}

#[test]
fn only_small_gaps_close_and_report_both_ends_without_editing_the_mesh() {
    let mesh = cracked(49);
    let layers = slice(&mesh, HEIGHTS).unwrap();
    assert_eq!(
        layers[0].warnings,
        [SectionWarning::JoinedGap {
            from: point(0, 0),
            to: point(49, 0)
        }]
    );
    assert_eq!(layers[0].regions[0].boundary, rectangle(0, 0, 4000));
    assert_eq!(mesh, cracked(49));
    assert_eq!(
        slice(&cracked(50), HEIGHTS),
        Err(SectionError::Open {
            layer: 1,
            point: point(0, 0)
        })
    );
}

#[test]
fn invalid_settings_empty_and_out_of_volume_are_distinct_failures() {
    for (first, subsequent) in [(0, 200), (200, -1), (200, i32::MAX)] {
        let heights = LayerHeights {
            first: Microns(first),
            subsequent: Microns(subsequent),
        };
        assert_eq!(slice(&[], heights), Err(SectionError::InvalidHeights));
    }
    assert_eq!(slice(&[], HEIGHTS), Err(SectionError::Empty));
    assert_eq!(
        slice(&block(0, 0, 1000, 90), HEIGHTS),
        Err(SectionError::Empty)
    );
    for p in [
        vertex(point(0, 0), -1),
        vertex(point(i32::MIN, 0), 0),
        vertex(point(0, i32::MAX), 0),
    ] {
        assert_eq!(
            slice(&[Triangle([p; 3])], HEIGHTS),
            Err(SectionError::OutsideVolume(p))
        );
    }
}

#[test]
fn one_reversed_face_is_located_without_turning_a_hole_into_a_solid() {
    let mut mesh = square_tube();
    let mut expected = slice(&mesh, HEIGHTS).unwrap();
    mesh[2].0.swap(0, 1);
    for layer in &mut expected {
        layer
            .warnings
            .push(SectionWarning::InconsistentWinding(point(5000, 5000)));
    }
    assert_eq!(slice(&mesh, HEIGHTS).unwrap(), expected);
    mesh.reverse();
    assert_eq!(slice(&mesh, HEIGHTS).unwrap(), expected);
}

#[test]
fn alternating_directions_use_nesting_for_the_outside_and_the_hole() {
    let mut mesh = square_tube();
    let expected = slice(&mesh, HEIGHTS).unwrap();
    for face in mesh.iter_mut().step_by(2) {
        face.0.swap(0, 1);
    }
    let layers = slice(&mesh, HEIGHTS).unwrap();
    assert_eq!(layers.len(), 5);
    for (layer, original) in layers.iter().zip(&expected) {
        assert_eq!(layer.regions, original.regions);
        assert_eq!(
            layer.warnings,
            [
                SectionWarning::InconsistentWinding(point(0, 0)),
                SectionWarning::InconsistentWinding(point(5000, 5000)),
            ]
        );
    }
}

#[test]
fn inconsistent_winding_does_not_hide_a_missing_face() {
    let mut mesh = block(0, 0, 4000, 200);
    mesh[0].0.swap(0, 1);
    mesh.remove(2);
    assert!(
        matches!(slice(&mesh, HEIGHTS), Err(SectionError::Open { layer:1, point:at })
        if at == point(4000,0) || at == point(4000,2000))
    );
}

#[test]
fn cancellation_in_either_stage_discards_progress_and_the_mesh_can_be_reused() {
    let mesh = block(0, 0, 1000, 600);
    for stop in [
        Progress::Faces { done: 0, total: 12 },
        Progress::Layers { done: 1, total: 3 },
    ] {
        let result = run(sections(&mesh, HEIGHTS, async |progress| {
            if progress == stop {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        }));
        assert_eq!(result, Err(SectionError::Cancelled));
    }
    let recovered = slice(&mesh, HEIGHTS).unwrap();
    assert_eq!(recovered.len(), 3);
    assert_eq!(recovered[2].regions[0].boundary, rectangle(0, 0, 1000));
}

#[test]
fn excessive_layers_and_dense_coincident_edges_stop_before_union() {
    assert_eq!(
        slice(&block(0, 0, 1000, 2_000_200), HEIGHTS),
        Err(Limit::Layers.into())
    );
    let mesh = block(0, 0, 1000, 200).repeat(400);
    assert_eq!(slice(&mesh, HEIGHTS), Err(Limit::Section.into()));
}

#[test]
fn too_many_unmatched_edges_require_repair_instead_of_guessing() {
    let triangle = block(0, 0, 1000, 200)[0];
    assert_eq!(slice(&[triangle; 129], HEIGHTS), Err(Limit::Section.into()));
}

#[test]
fn a_single_overloaded_layer_stops_during_cutting() {
    let triangle = block(0, 0, 1000, 200)[0];
    let result = run(sections(
        &vec![triangle; 65_537],
        HEIGHTS,
        async |progress| match progress {
            Progress::Faces { .. } => ControlFlow::Continue(()),
            Progress::Layers { .. } => ControlFlow::Break(()),
        },
    ));
    assert_eq!(result, Err(Limit::Section.into()));
}

#[test]
fn new_faces_must_fit_alongside_faces_carried_over_from_below() {
    let mut mesh = block(0, 0, 1000, 400);
    let mut triangle = mesh[0];
    triangle.0[0].z = Microns(200);
    triangle.0[1].z = Microns(200);
    mesh.extend(std::iter::repeat_n(triangle, 65_536));
    assert_eq!(slice(&mesh, HEIGHTS), Err(Limit::Section.into()));
}

#[test]
fn many_broken_rings_stop_before_unbounded_winding_recovery() {
    let mut mesh = Vec::new();
    for i in 0..129 {
        let mut part = block(i * 2000, 0, 1000, 200);
        part[0].0.swap(0, 1);
        mesh.extend(part);
    }
    assert_eq!(slice(&mesh, HEIGHTS), Err(Limit::Section.into()));
}

const FINE: LayerHeights = LayerHeights {
    first: Microns(100),
    subsequent: Microns(100),
};

#[test]
fn textured_barrel_preserves_the_curved_profile_and_surface_ridges() {
    let mesh = textured_barrel();
    assert_eq!(mesh.len(), 2_050_048);
    let layers = slice(&mesh, FINE).unwrap();
    assert_eq!(layers.len(), 1000);
    for (i, layer) in layers.iter().enumerate() {
        assert_eq!(layer.regions.len(), 1);
        let outline = &layer.regions[0];
        assert!(outline.boundary.len() >= 1024, "lost ridges on layer {i}");
        assert!(outline.holes.is_empty());
        assert!(layer.warnings.is_empty());
    }
    for (i, expected) in [(0, 40_300), (500, 50_300), (999, 40_300)] {
        let right = layers[i].regions[0]
            .boundary
            .iter()
            .map(|p| p.x.0)
            .max()
            .unwrap();
        assert!((right - 60_000 - expected).abs() <= 50);
    }
}

#[test]
fn tall_column_preserves_the_flutes_over_two_thousand_layers() {
    let layers = slice(&tall_column(), FINE).unwrap();
    assert_eq!(layers.len(), 2000);
    assert_eq!(layers[1999].top, Microns(200_000));
    for layer in layers {
        assert_eq!(layer.regions.len(), 1);
        assert!(layer.regions[0].boundary.len() >= 768);
        assert!(layer.regions[0].boundary.contains(&point(70_000, 40_000)));
        assert!(layer.warnings.is_empty());
    }
}

#[test]
fn dial_plate_keeps_all_teeth_on_one_hundred_separate_islands() {
    let layers = slice(&dial_plate(), FINE).unwrap();
    assert_eq!(layers.len(), 80);
    for layer in layers {
        assert_eq!(layer.regions.len(), 100);
        for region in layer.regions {
            assert!(region.boundary.len() >= 128);
            assert!(region.holes.is_empty());
        }
        assert!(layer.warnings.is_empty());
    }
}

#[test]
fn faces_and_intersections_are_limited_independently() {
    let triangle = block(0, 0, 1000, 2_000_000)[0];
    let result = slice(&vec![triangle; 4_500_001], HEIGHTS);
    assert_eq!(result, Err(Limit::Faces.into()));
    assert_eq!(
        slice(&vec![triangle; 3201], HEIGHTS),
        Err(Limit::Cuts.into())
    );
}

#[test]
fn a_mid_mesh_checkpoint_can_yield_before_cancellation() {
    let mesh = block(0, 0, 1000, 200).repeat(500);
    let mut waiting = true;
    let mut slice = std::pin::pin!(sections(&mesh, HEIGHTS, async |progress| {
        if let Progress::Faces {
            done: 1..,
            total: 6000,
        } = progress
        {
            return std::future::poll_fn(|cx| {
                if std::mem::take(&mut waiting) {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                } else {
                    Poll::Ready(ControlFlow::Break(()))
                }
            })
            .await;
        }
        ControlFlow::Continue(())
    }));
    let mut context = Context::from_waker(Waker::noop());
    assert_eq!(slice.as_mut().poll(&mut context), Poll::Pending);
    assert_eq!(
        slice.as_mut().poll(&mut context),
        Poll::Ready(Err(SectionError::Cancelled))
    );
}

#[test]
fn identical_solids_and_a_vertex_touching_the_plane_do_not_add_an_island() {
    let mut mesh = block(-1000, -1000, 2000, 200).repeat(2);
    let tip = vertex(point(5000, 5000), 100);
    let high = vertex(point(6000, 6000), 200);
    mesh.push(Triangle([tip, high, vertex(point(5000, 6000), 200)]));
    assert_eq!(
        slice(&mesh, HEIGHTS).unwrap()[0].regions,
        [Region {
            boundary: rectangle(-1000, -1000, 2000).to_vec(),
            holes: vec![]
        }]
    );
}
