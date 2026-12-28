mod bed;
mod paths;

use std::ops::ControlFlow;

use slicer_engine::{
    Limit, Microns, OverhangSlope, Progress, Region, Section, SupportDemand, SupportError,
    Triangle, support_demand,
};

use super::fixtures::{block, point, square_tube};
use super::{HEIGHTS, run, slice};

fn rect(x0: i32, y0: i32, x1: i32, y1: i32) -> Region {
    Region {
        boundary: vec![point(x0, y0), point(x1, y0), point(x1, y1), point(x0, y1)],
        holes: vec![],
    }
}

fn layer(bottom: i32, top: i32, regions: Vec<Region>) -> Section {
    Section {
        bottom: Microns(bottom),
        top: Microns(top),
        regions,
        warnings: vec![],
    }
}

fn demand(sections: &[Section], slope: u16) -> Result<Vec<SupportDemand>, SupportError> {
    run(support_demand(
        sections,
        OverhangSlope::try_new(slope)?,
        async |_| ControlFlow::Continue(()),
    ))
}

fn lift(mesh: &mut [Triangle], by: i32) {
    for v in mesh.iter_mut().flat_map(|t| &mut t.0) {
        v.z.0 += by;
    }
}

#[test]
fn a_straight_bed_contacting_prism_does_not_request_support() {
    let model = block(0, 0, 6000, 1200);
    let stack = slice(&model, HEIGHTS).unwrap();
    assert_eq!(stack.len(), 6);
    assert_eq!(demand(&stack, 0), Ok(vec![]));
}

#[test]
fn a_ledge_uses_the_actual_midpoint_separation_at_a_layer_height_change() {
    let layers = [
        layer(0, 300, vec![rect(0, 0, 4000, 4000)]),
        layer(300, 501, vec![rect(0, 0, 4325, 4000)]),
        layer(501, 702, vec![rect(0, 0, 4325, 4000)]),
    ];
    let expected = |x| {
        vec![SupportDemand {
            layer: 2,
            regions: vec![rect(x, 0, 4325, 4000)],
        }]
    };
    // 250.5 µm × 50%, rounded down to 125 µm.
    assert_eq!(demand(&layers, 50), Ok(expected(4125)));
    assert_eq!(demand(&layers, 0), Ok(expected(4000)));
}

#[test]
fn a_cap_above_a_through_hole_requests_the_unbacked_area_inside_the_hole() {
    let mut model = square_tube();
    let mut cap = block(0, 0, 20_000, 400);
    lift(&mut cap, 1000);
    model.extend(cap);
    let expected = vec![SupportDemand {
        layer: 6,
        regions: vec![rect(5100, 5100, 14_900, 14_900)],
    }];
    assert_eq!(
        demand(&slice(&model, HEIGHTS).unwrap(), 50).unwrap(),
        expected
    );
    model.reverse();
    for Triangle(vertices) in &mut model {
        vertices.rotate_left(1);
    }
    assert_eq!(
        demand(&slice(&model, HEIGHTS).unwrap(), 50).unwrap(),
        expected
    );
}

#[test]
fn a_floating_part_requests_its_whole_first_exposed_layer() {
    let mut model = block(-2500, 500, 5000, 600);
    lift(&mut model, 200);
    let stack = slice(&model, HEIGHTS).unwrap();
    assert!(stack[0].regions.is_empty());
    assert_eq!(
        demand(&stack, 100),
        Ok(vec![SupportDemand {
            layer: 2,
            regions: vec![rect(-2500, 500, 2500, 5500)],
        }])
    );
}

#[test]
fn a_sharp_corner_does_not_exempt_material_beyond_its_bevel() {
    let ledge = rect(20_600, 20_600, 20_800, 20_800);
    let stack = [
        layer(0, 1000, vec![rect(0, 0, 20_000, 20_000)]),
        layer(1000, 2000, vec![ledge.clone()]),
    ];
    assert_eq!(
        demand(&stack, 100),
        Ok(vec![SupportDemand {
            layer: 2,
            regions: vec![ledge],
        }])
    );
}

#[test]
fn bad_bounds_and_polygon_inputs_do_not_become_support_demand() {
    assert_eq!(demand(&[], 0), Err(SupportError::NoLayers));
    assert_eq!(demand(&[], 201), Err(SupportError::InvalidSlope));
    let mut stack = [layer(0, 200, vec![]), layer(201, 400, vec![])];
    assert_eq!(demand(&stack, 100), Err(SupportError::InvalidLayer(2)));
    stack[1].bottom = Microns(200);
    let mut opening = rect(0, 0, 3000, 3000);
    opening.boundary.reverse();
    stack[1].regions.push(opening);
    assert_eq!(demand(&stack, 100), Err(SupportError::InvalidRegion(2)));
}

#[test]
fn a_large_replacement_mask_is_refused_before_building_geometry() {
    let oversized = Region {
        boundary: vec![point(0, 0); 65_537],
        holes: vec![],
    };
    assert_eq!(
        demand(&[layer(0, 200, vec![oversized])], 100),
        Err(Limit::Section.into())
    );
}

#[test]
fn many_empty_rings_cannot_bypass_the_input_budget() {
    let malformed = Region {
        holes: vec![vec![]; 65_537],
        ..rect(0, 0, 4000, 4000)
    };
    assert_eq!(
        demand(&[layer(0, 200, vec![malformed])], 100),
        Err(Limit::Section.into())
    );
}

#[test]
fn an_excessive_number_of_layers_or_potential_crossings_rejects_the_analysis() {
    let stack: Vec<_> = (0..10_001).map(|i| layer(i, i + 1, vec![])).collect();
    assert_eq!(demand(&stack, 100), Err(Limit::Layers.into()));
    let mut mat = rect(0, 0, 6000, 6000);
    mat.holes = (0..30)
        .flat_map(|x| {
            (0..30).map(move |y| {
                let (x, y) = (1000 + 20 * x, 1000 + 20 * y);
                let mut ring = rect(x, y, x + 10, y + 10).boundary;
                ring.reverse();
                ring
            })
        })
        .collect();
    let mut stack = [
        layer(0, 200, vec![mat]),
        layer(200, 400, vec![rect(0, 0, 8000, 6000)]),
    ];
    assert_eq!(demand(&stack, 100), Err(Limit::Section.into()));
    stack[0].regions = vec![rect(0, 0, 6000, 6000)];
    assert_eq!(
        demand(&stack, 100),
        Ok(vec![SupportDemand {
            layer: 2,
            regions: vec![rect(6200, 0, 8000, 6000)],
        }])
    );
}

#[test]
fn cancellation_at_completion_discards_the_demand_and_retry_recovers_it() {
    let stack = [
        layer(0, 200, vec![]),
        layer(200, 400, vec![rect(0, 0, 6000, 6000)]),
    ];
    let result = run(support_demand(
        &stack,
        OverhangSlope::try_new(50).unwrap(),
        async |progress| {
            if progress == (Progress::Layers { done: 2, total: 2 }) {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        },
    ));
    assert_eq!(result, Err(SupportError::Cancelled));
    assert_eq!(
        demand(&stack, 50),
        Ok(vec![SupportDemand {
            layer: 2,
            regions: vec![rect(0, 0, 6000, 6000)],
        }])
    );
}
