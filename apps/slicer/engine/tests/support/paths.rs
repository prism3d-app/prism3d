use slicer_engine::{
    BedSupportSettings, ExtrusionMove, Flow, Role, SolidError, SupportLineSettings,
    SupportPathPlan, bed_supports, support_paths,
};

use super::*;

const LINES: SupportLineSettings = SupportLineSettings {
    width: Microns(400),
    pitch: Microns(1000),
};

fn paths(
    stack: &[Section],
    xy_gap: i32,
    z_gap: i32,
    settings: SupportLineSettings,
) -> Result<SupportPathPlan, SupportError> {
    let masks = run(bed_supports(
        stack,
        BedSupportSettings {
            slope: OverhangSlope::try_new(0).unwrap(),
            section_xy_gap: Microns(xy_gap),
            z_gap: Microns(z_gap),
        },
        async |_| ControlFlow::Continue(()),
    ))?;
    run(support_paths(&masks, settings, async |_| {
        ControlFlow::Continue(())
    }))
}

#[test]
fn split_columns_get_stacked_beads_at_the_actual_layer_heights() {
    let stack = [
        layer(0, 250, vec![rect(4000, -1000, 6000, 5000)]),
        layer(250, 450, vec![]),
        layer(450, 700, vec![]),
        layer(700, 900, vec![rect(0, 0, 10_000, 4000)]),
    ];
    let plan = paths(&stack, 500, 250, LINES).unwrap();
    for (layer, flow) in plan.layers[..2].iter().zip([100_000, 80_000]) {
        let expected = [1000, 2000, 3000].into_iter().flat_map(|y| {
            [(205, 3291), (6709, 9795)]
                .into_iter()
                .map(move |(from, to)| ExtrusionMove {
                    role: Role::Support,
                    from: point(from, y),
                    to: point(to, y),
                    width: Microns(400),
                    flow: Flow(flow),
                })
        });
        assert!(layer.moves().eq(expected));
    }
    assert_eq!(plan.layers[1].top, Microns(450));
    assert!(plan.layers[2..].iter().all(|layer| layer.lines.is_empty()));
    assert_eq!(plan.contacts.len(), 1);
    assert_eq!(plan.contacts[0].layer, 4);
    let unbacked: i64 = plan.contacts[0].unbacked.iter().map(area).sum();
    // Two 3.496×4 mm reachable columns minus six 3.086×0.4 mm strips.
    assert_eq!(unbacked, 20_561_600);
}

fn area(region: &Region) -> i64 {
    let twice = |ring: &[slicer_engine::Point]| {
        ring.iter()
            .zip(ring.iter().cycle().skip(1))
            .map(|(a, b)| i64::from(a.x.0) * i64::from(b.y.0) - i64::from(b.x.0) * i64::from(a.y.0))
            .sum::<i64>()
    };
    (twice(&region.boundary) + region.holes.iter().map(|ring| twice(ring)).sum::<i64>()) / 2
}

#[test]
fn a_hole_in_a_support_mask_splits_the_bead_without_bridging_the_blocker() {
    let stack = [
        layer(0, 200, vec![rect(4000, 2500, 6000, 5500)]),
        layer(200, 400, vec![]),
        layer(400, 600, vec![rect(0, 0, 10_000, 8000)]),
    ];
    let plan = paths(&stack, 500, 0, LINES).unwrap();
    let across = plan.layers[1].moves().filter(|m| m.from.y == Microns(4000));
    assert!(across.map(|m| (m.from, m.to)).eq([
        (point(205, 4000), point(3291, 4000)),
        (point(6709, 4000), point(9795, 4000))
    ]));
    for movement in plan.layers[1].moves() {
        let (y, x0, x1) = (movement.from.y.0, movement.from.x.0, movement.to.x.0);
        assert!(y + 200 <= 2000 || y - 200 >= 6000 || x1 + 200 <= 3500 || x0 - 200 >= 6500);
    }
}

#[test]
fn reachable_parts_without_a_fitting_stroke_stay_unbacked() {
    let thin = rect(0, -1000, 3000, -700);
    let between_rows = rect(0, 1100, 3000, 1700);
    let stack = [
        layer(0, 200, vec![]),
        layer(200, 400, vec![thin.clone(), between_rows.clone()]),
    ];
    let plan = paths(&stack, 0, 0, LINES).unwrap();
    assert!(plan.layers.iter().all(|layer| layer.lines.is_empty()));
    assert_eq!(plan.contacts.len(), 1);
    assert_eq!(plan.contacts[0].layer, 2);
    assert_eq!(plan.contacts[0].unbacked, [thin, between_rows]);
}

#[test]
fn zero_or_excessive_hatch_work_is_not_returned_as_a_successful_partial_plan() {
    let stack = [
        layer(0, 200, vec![]),
        layer(200, 400, vec![rect(0, -7_000_000, 1000, 7_000_000)]),
    ];
    assert_eq!(
        paths(
            &stack,
            0,
            0,
            SupportLineSettings {
                pitch: Microns(0),
                ..LINES
            }
        ),
        Err(SupportError::InvalidBeads)
    );
    assert_eq!(
        paths(
            &stack,
            0,
            0,
            SupportLineSettings {
                pitch: Microns(100),
                width: Microns(100)
            }
        ),
        Err(SupportError::Hatch(SolidError::Limit))
    );
}

#[test]
fn a_hatch_with_too_many_emitted_strokes_returns_an_output_limit() {
    let stack = [
        layer(0, 200, vec![]),
        layer(200, 400, vec![rect(0, 0, 1000, 4_000_000)]),
    ];
    assert_eq!(
        paths(
            &stack,
            0,
            0,
            SupportLineSettings {
                pitch: Microns(100),
                width: Microns(100)
            }
        ),
        Err(Limit::Output.into())
    );
}

#[test]
fn cancellation_during_hatching_or_before_return_discards_the_paths() {
    let stack = [
        layer(0, 200, vec![]),
        layer(200, 400, vec![rect(0, 0, 4000, 4000)]),
    ];
    let masks = run(bed_supports(
        &stack,
        BedSupportSettings {
            slope: OverhangSlope::try_new(0).unwrap(),
            section_xy_gap: Microns(0),
            z_gap: Microns(0),
        },
        async |_| ControlFlow::Continue(()),
    ))
    .unwrap();
    for stop in [Some(3), None] {
        let mut calls = 0;
        let interrupted = run(support_paths(&masks, LINES, async |progress| {
            calls += 1;
            if stop == Some(calls)
                || (stop.is_none() && progress == (Progress::Layers { done: 3, total: 3 }))
            {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        }));
        assert_eq!(interrupted, Err(SupportError::Cancelled));
    }
    assert_eq!(
        run(support_paths(&masks, LINES, async |_| {
            ControlFlow::Continue(())
        }))
        .unwrap()
        .layers[0]
            .moves()
            .count(),
        3
    );
}
