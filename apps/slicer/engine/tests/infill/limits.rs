use super::*;
use slicer_engine::{Limit, Progress, SolidError};

#[test]
fn cancellation_during_rows_or_at_completion_returns_no_paths_and_can_restart() {
    let mut layer = remaining(0, vec![]);
    layer.exposed_top = vec![rect(0, 0, 200_000, 200_000)];
    let layers = [layer];
    let mut settings = options(InfillPattern::Grid, 0);
    settings.ironing = true;
    for stop in [Some(9), None] {
        let mut calls = 0;
        let interrupted = run(infill(&layers, settings, async |progress| {
            calls += 1;
            if stop == Some(calls)
                || (stop.is_none() && progress == (Progress::Layers { done: 1, total: 1 }))
            {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        }));
        assert_eq!(interrupted, Err(SolidError::Cancelled.into()));
    }
    let recovered = finish(&layers, settings).unwrap();
    assert_eq!(recovered[0].moves().count(), 1999);
    assert_eq!(recovered[0].moves().next().unwrap().from, point(100, 52));
}

#[test]
fn invalid_settings_or_replacement_masks_fail_without_using_unbounded_coordinates() {
    let mut settings = options(InfillPattern::Rectilinear, 101);
    let mut layers = [remaining(0, vec![rect(0, 0, 4000, 4000)])];
    assert_eq!(finish(&layers, settings), Err(InfillError::InvalidDensity));
    settings.density = 20;
    assert_eq!(finish(&[], settings), Err(SolidError::Mismatch.into()));
    layers[0].top = Microns(10_000_001);
    assert_eq!(finish(&layers, settings), Err(SolidError::Mismatch.into()));
    layers[0].top = Microns(200);
    layers[0].interior[0].boundary[1].x = Microns(i32::MAX);
    assert_eq!(
        finish(&layers, settings),
        Err(SolidError::InvalidRegion(1).into())
    );
    layers[0].interior[0] = rect(0, 0, 4000, 4000);
    assert_eq!(finish(&layers, settings).unwrap()[0].paths.len(), 2);
}

#[test]
fn too_many_layers_or_mask_vertices_return_a_limit() {
    let settings = options(InfillPattern::Grid, 40);
    let layers: Vec<_> = (0..10_001).map(|i| remaining(i, vec![])).collect();
    assert_eq!(finish(&layers, settings), Err(SolidError::Limit.into()));
    let mut layer = remaining(0, vec![rect(0, 0, 4000, 4000)]);
    layer.interior[0].boundary = vec![point(0, 0); 65_537];
    assert_eq!(finish(&[layer], settings), Err(SolidError::Limit.into()));
}

#[test]
fn too_many_ironing_rows_or_crossings_return_a_limit() {
    let mut settings = options(InfillPattern::Rectilinear, 0);
    settings.ironing = true;
    let mut layer = remaining(0, vec![]);
    layer.exposed_top = vec![rect(-4_000_000, -4_000_000, 8_000_000, 8000)];
    assert_eq!(
        finish(std::slice::from_ref(&layer), settings),
        Err(SolidError::Limit.into())
    );
    layer.exposed_top = vec![rect(0, 0, 6_000_000, 10_000)];
    layer.exposed_top[0].holes = [1000, 3000, 5000]
        .map(|y| window(1000, y, 5_998_000, 1200))
        .to_vec();
    assert_eq!(finish(&[layer], settings), Err(SolidError::Limit.into()));
}

#[test]
fn close_offset_edges_exhaust_the_split_budget_before_building_contours() {
    let mut shape = rect(0, 0, 4000, 4000);
    shape.holes = (0..30)
        .flat_map(|x| (0..30).map(move |y| window(1000 + x * 20, 1000 + y * 20, 10, 10)))
        .collect();
    let layers = [remaining(0, vec![shape])];
    assert_eq!(
        finish(&layers, options(InfillPattern::Concentric, 40)),
        Err(SolidError::Crossings(Limit::Section).into())
    );
}

#[test]
fn a_200_mm_panel_keeps_sparse_volume_at_print_scale_and_finishes_only_its_top() {
    let mut layers = (0..499)
        .map(|i| remaining(i, vec![rect(0, 0, 200_000, 200_000)]))
        .collect::<Vec<_>>();
    let mut cap = remaining(499, vec![]);
    cap.exposed_top = vec![rect(0, 0, 200_000, 200_000)];
    layers.push(cap);
    let mut settings = options(InfillPattern::Grid, 15);
    settings.ironing = true;
    let plan = finish(&layers, settings).unwrap();
    let requested = 200_000_f64.powi(2) * 200. * 0.15;
    for layer in &plan[..499] {
        assert_eq!(layer.paths.len(), 76);
        assert!((0.99..1.01).contains(&(volume(layer.moves()) / requested)));
    }
    assert_eq!(plan[499].top, Microns(100_000));
    assert_eq!(plan[499].paths.len(), 1999);
    assert!(
        plan[499]
            .moves()
            .all(|m| m.role == Role::Ironing && m.flow == Flow(2000))
    );
}
