use slicer_engine::{BedSupportPlan, BedSupportSettings, bed_supports};

use super::*;

fn settings(xy_gap: i32, z_gap: i32) -> BedSupportSettings {
    BedSupportSettings {
        slope: OverhangSlope::try_new(0).unwrap(),
        section_xy_gap: Microns(xy_gap),
        z_gap: Microns(z_gap),
    }
}

fn plan(stack: &[Section], xy: i32, z: i32) -> Result<BedSupportPlan, SupportError> {
    run(bed_supports(stack, settings(xy, z), async |_| {
        ControlFlow::Continue(())
    }))
}

#[test]
fn a_partial_bed_blocker_splits_a_later_overhang_with_lateral_clearance() {
    let stack = [
        layer(0, 250, vec![rect(4000, -1000, 6000, 5000)]),
        layer(250, 450, vec![]),
        layer(450, 700, vec![]),
        layer(700, 900, vec![rect(0, 0, 10_000, 4000)]),
    ];
    let columns = [rect(0, 0, 3496, 4000), rect(6504, 0, 10_000, 4000)];
    for (gap, ceiling) in [(250, 2), (251, 1)] {
        let result = plan(&stack, 500, gap).unwrap();
        let [contact] = result.contacts() else {
            panic!("the roof should be the only overhang");
        };
        assert_eq!(contact.demand.layer, 4);
        assert_eq!(contact.demand.regions, [rect(0, 0, 10_000, 4000)]);
        assert_eq!(contact.ceiling, Some(ceiling));
        assert_eq!(&*contact.reached, &columns);
        assert_eq!(&*contact.unreachable, &[rect(3496, 0, 6504, 4000)]);
        let highest = &result.layers()[ceiling - 1];
        assert_eq!(
            highest.top,
            if gap == 250 {
                Microns(450)
            } else {
                Microns(250)
            }
        );
        assert!(stack[3].bottom.0 - highest.top.0 >= gap);
        for layer in &result.layers()[..ceiling] {
            assert_eq!(&*layer.regions, &columns);
        }
        assert!(
            result.layers()[ceiling..]
                .iter()
                .all(|layer| layer.regions.is_empty())
        );
    }
}

#[test]
fn material_between_the_support_top_and_overhang_also_blocks_the_column() {
    let stack = [
        layer(0, 250, vec![]),
        layer(250, 450, vec![rect(4000, -1000, 6000, 5000)]),
        layer(450, 700, vec![]),
        layer(700, 900, vec![rect(0, 0, 10_000, 4000)]),
    ];
    let result = plan(&stack, 500, 251).unwrap();
    assert_eq!(result.contacts().len(), 2);
    assert_eq!(result.contacts()[0].ceiling, None);
    let upper = &result.contacts()[1];
    assert_eq!(upper.ceiling, Some(1));
    assert_eq!(&*upper.unreachable, &[rect(4000, 0, 6000, 4000)]);
    assert_eq!(
        &*result.layers()[0].regions,
        &[rect(0, 0, 4000, 4000), rect(6000, 0, 10_000, 4000)]
    );
}

#[test]
fn a_clear_hole_remains_empty_until_an_overhang_requests_support_in_it() {
    let mut tube = square_tube();
    assert!(
        plan(&slice(&tube, HEIGHTS).unwrap(), 400, 200)
            .unwrap()
            .contacts()
            .is_empty()
    );
    let mut cap = block(0, 0, 20_000, 400);
    lift(&mut cap, 1000);
    tube.extend(cap);
    let result = plan(&slice(&tube, HEIGHTS).unwrap(), 400, 200).unwrap();
    let reached = [rect(5404, 5404, 14_596, 14_596)];
    let contact = &result.contacts()[0];
    assert_eq!(contact.demand.layer, 6);
    assert_eq!(contact.ceiling, Some(4));
    assert_eq!(&*contact.reached, &reached);
    let mut border = rect(5000, 5000, 15_000, 15_000);
    let mut hole = reached[0].boundary.clone();
    hole[1..].reverse();
    border.holes.push(hole);
    assert_eq!(&*contact.unreachable, &[border]);
    assert_eq!(result.layers()[3].top, Microns(800));
    assert_eq!(&*result.layers()[3].regions, &reached);
    assert!(result.layers()[4].regions.is_empty());
}

#[test]
fn columns_with_different_ceilings_share_lower_layers_without_extending_the_shorter_column() {
    let low = rect(0, 0, 3000, 3000);
    let high = rect(5000, 0, 8000, 3000);
    let stack = [
        layer(0, 200, vec![]),
        layer(200, 400, vec![]),
        layer(400, 600, vec![low.clone()]),
        layer(600, 800, vec![]),
        layer(800, 1000, vec![high.clone()]),
    ];
    let result = plan(&stack, 0, 200).unwrap();
    assert_eq!(result.contacts().len(), 2);
    assert_eq!(result.contacts()[0].ceiling, Some(1));
    assert_eq!(result.contacts()[1].ceiling, Some(3));
    assert_eq!(&*result.layers()[0].regions, &[low, high.clone()]);
    for layer in &result.layers()[1..3] {
        assert_eq!(&*layer.regions, std::slice::from_ref(&high));
    }
    assert!(result.layers()[3].regions.is_empty());
}

#[test]
fn lack_of_z_room_reports_the_whole_demand_instead_of_moving_the_model_or_inserting_a_layer() {
    let part = rect(0, 0, 3000, 3000);
    let stack = [layer(0, 200, vec![]), layer(200, 450, vec![part.clone()])];
    let result = plan(&stack, 0, 1).unwrap();
    let contact = &result.contacts()[0];
    assert_eq!(contact.ceiling, None);
    assert!(contact.reached.is_empty());
    assert_eq!(&*contact.unreachable, &[part]);
    assert_eq!(result.layers().len(), 2);
    assert!(result.layers().iter().all(|layer| layer.regions.is_empty()));
    assert_eq!(plan(&stack, -1, 0), Err(SupportError::InvalidClearance));
    assert_eq!(plan(&stack, 0, -1), Err(SupportError::InvalidClearance));
}

#[test]
fn cancellation_during_reachability_discards_all_columns_and_allows_retry() {
    let stack = [
        layer(0, 200, vec![rect(4000, 0, 6000, 4000)]),
        layer(200, 400, vec![]),
        layer(400, 600, vec![rect(0, 0, 10_000, 4000)]),
    ];
    let mut analysed = false;
    let result = run(bed_supports(&stack, settings(500, 0), async |progress| {
        if analysed {
            return ControlFlow::Break(());
        }
        analysed = progress == (Progress::Layers { done: 3, total: 9 });
        ControlFlow::Continue(())
    }));
    assert_eq!(result, Err(SupportError::Cancelled));
    let recovered = plan(&stack, 500, 0).unwrap();
    assert_eq!(recovered.contacts()[0].ceiling, Some(2));
    assert_eq!(
        &*recovered.contacts()[0].reached,
        &[rect(0, 0, 3496, 4000), rect(6504, 0, 10_000, 4000)]
    );
}
