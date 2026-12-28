mod limits;
mod surfaces;

use std::ops::ControlFlow;

use super::{point, run};
use slicer_engine::{
    ExtrusionMove, Flow, InfillError, InfillLayer, InfillPattern, InfillSettings, Microns, Path,
    Point, Region, Role, SolidLayer, WallSettings, infill,
};

fn options(pattern: InfillPattern, density: u8) -> InfillSettings {
    InfillSettings {
        beads: WallSettings::try_new(Microns(400), Microns(400), 2).unwrap(),
        pattern,
        density,
        minimum_sparse_area: 0,
        ironing: false,
    }
}

fn rect(x: i32, y: i32, w: i32, h: i32) -> Region {
    Region {
        boundary: vec![
            point(x, y),
            point(x + w, y),
            point(x + w, y + h),
            point(x, y + h),
        ],
        holes: vec![],
    }
}

fn window(x: i32, y: i32, w: i32, h: i32) -> Vec<Point> {
    let mut ring = rect(x, y, w, h).boundary;
    ring[1..].reverse();
    ring
}

fn remaining(index: i32, interior: Vec<Region>) -> SolidLayer {
    SolidLayer {
        bottom: Microns(index * 200),
        top: Microns((index + 1) * 200),
        lines: vec![],
        exposed_top: vec![],
        exposed_bottom: vec![],
        solid: vec![],
        interior,
    }
}

fn finish(
    layers: &[SolidLayer],
    settings: InfillSettings,
) -> Result<Vec<InfillLayer>, InfillError> {
    run(infill(
        layers,
        settings,
        async |_| ControlFlow::Continue(()),
    ))
}

fn volume(moves: impl Iterator<Item = ExtrusionMove>) -> f64 {
    moves
        .map(|m| {
            let length = f64::from(m.to.x.0 - m.from.x.0).hypot(f64::from(m.to.y.0 - m.from.y.0));
            length * m.flow.0 as f64
        })
        .sum()
}

#[test]
fn zero_is_hollow_and_full_density_uses_one_solid_pass_regardless_of_pattern() {
    let layers = [remaining(0, vec![rect(-2000, -2000, 8000, 6000)])];
    for pattern in [
        InfillPattern::Rectilinear,
        InfillPattern::Grid,
        InfillPattern::Concentric,
    ] {
        let mut settings = options(pattern, 0);
        settings.minimum_sparse_area = u64::MAX;
        assert!(finish(&layers, settings).unwrap()[0].paths.is_empty());
        settings.density = 100;
        settings.minimum_sparse_area = 0;
        let filled = finish(&layers, settings).unwrap();
        let expected = (0..15).map(|i| {
            let y = -1800 + 400 * i;
            ExtrusionMove {
                role: Role::InternalSolid,
                from: point(-2000, y),
                to: point(6000, y),
                width: Microns(400),
                flow: Flow(80_000),
            }
        });
        assert!(filled[0].moves().eq(expected));
        assert_eq!(volume(filled[0].moves()), 9_600_000_000.);
    }
}

#[test]
fn rectilinear_rotates_each_layer_including_after_an_empty_layer() {
    let layers = [
        remaining(0, vec![rect(-2000, -2000, 8000, 8000)]),
        remaining(1, vec![]),
        remaining(2, vec![rect(-2000, -2000, 8000, 8000)]),
        remaining(3, vec![rect(-2000, -2000, 8000, 8000)]),
    ];
    let plan = finish(&layers, options(InfillPattern::Rectilinear, 20)).unwrap();
    let rows = [-1000, 1000, 3000, 5000];
    let horizontal = |z: usize| {
        let moves = plan[z].moves().collect::<Vec<_>>();
        assert_eq!(moves.iter().map(|m| m.from.y.0).collect::<Vec<_>>(), rows);
        assert!(
            moves
                .iter()
                .all(|m| m.from.y == m.to.y && m.from.x < m.to.x)
        );
    };
    horizontal(0);
    assert!(plan[1].paths.is_empty());
    horizontal(2);
    assert_eq!(
        plan[3].moves().map(|m| m.from.x.0).collect::<Vec<_>>(),
        rows
    );
    assert!(
        plan[3]
            .moves()
            .all(|m| m.from.x == m.to.x && m.from.y < m.to.y)
    );
}

#[test]
fn grid_splits_the_material_between_both_directions_instead_of_doubling_it() {
    let layers = [remaining(0, vec![rect(0, 0, 40_000, 40_000)])];
    for (density, rows_per_axis, flow) in [
        (5, 3, 66_664),
        (20, 10, 80_000),
        (40, 20, 80_000),
        (80, 40, 80_000),
    ] {
        let plan = finish(&layers, options(InfillPattern::Grid, density)).unwrap();
        let moves = plan[0].moves().collect::<Vec<_>>();
        let (x, y) = moves.split_at(rows_per_axis);
        assert_eq!(y.len(), x.len());
        assert!(x.iter().all(|m| m.from.y == m.to.y && m.from.x < m.to.x));
        assert!(y.iter().all(|m| m.from.x == m.to.x && m.from.y < m.to.y));
        assert!(
            moves
                .iter()
                .all(|m| m.role == Role::SparseInfill && m.flow == Flow(flow))
        );
        let requested = 40_000_f64.powi(2) * 200. * f64::from(density) / 100.;
        assert!((0.98..1.02).contains(&(volume(plan[0].moves()) / requested)));
    }
}

#[test]
fn grid_respects_openings_and_keeps_disconnected_islands_separate() {
    let mut ring = rect(0, 0, 16_000, 16_000);
    ring.holes = vec![window(5000, 5000, 6000, 6000)];
    let layers = [remaining(0, vec![ring, rect(20_000, -4000, 4000, 4000)])];
    let plan = finish(&layers, options(InfillPattern::Grid, 40)).unwrap();
    let moves = plan[0].moves().collect::<Vec<_>>();
    let (annulus, detached) = moves.split_at(24);
    assert_eq!(detached.len(), 4);
    assert!(
        detached
            .iter()
            .all(|m| m.from.x.0 > 20_000 && m.to.x.0 < 24_000)
    );
    for m in annulus {
        assert!(m.from.x.0 >= 200 && m.from.y.0 >= 200);
        assert!(m.to.x.0 <= 15_800 && m.to.y.0 <= 15_800);
        assert!(
            m.to.x.0 <= 4800 || m.from.x.0 >= 11_200 || m.to.y.0 <= 4800 || m.from.y.0 >= 11_200,
            "{m:?}"
        );
    }
}

#[test]
fn concentric_keeps_closed_outside_and_hole_tracks_at_successive_pitches() {
    let mut ring = rect(0, 0, 16_000, 16_000);
    ring.holes = vec![window(6000, 6000, 4000, 4000)];
    let layers = [remaining(0, vec![ring])];
    let plan = finish(&layers, options(InfillPattern::Concentric, 40)).unwrap();
    let expected = [
        rect(500, 500, 15_000, 15_000).boundary,
        window(5500, 5500, 5000, 5000),
        rect(1500, 1500, 13_000, 13_000).boundary,
        window(4500, 4500, 7000, 7000),
        rect(2500, 2500, 11_000, 11_000).boundary,
        window(3500, 3500, 9000, 9000),
    ];
    assert_eq!(plan[0].paths.len(), expected.len());
    for (path, points) in plan[0].paths.iter().zip(expected) {
        assert_eq!(path.line.path, Path::Closed(points));
        assert_eq!(path.line.segments().count(), 4);
    }
    let actual = volume(plan[0].moves());
    let requested = (16_000_f64.powi(2) - 4000_f64.powi(2)) * 200. * 0.40;
    assert_eq!(actual, requested);
}

#[test]
fn concentric_low_density_keeps_a_loop_without_turning_a_small_pocket_solid() {
    let layers = [remaining(0, vec![rect(0, 0, 4000, 4000)])];
    let plan = finish(&layers, options(InfillPattern::Concentric, 2)).unwrap();
    assert_eq!(plan[0].paths.len(), 1);
    assert_eq!(plan[0].paths[0].line.role, Role::SparseInfill);
    assert_eq!(
        plan[0].paths[0].line.path,
        Path::Closed(rect(202, 202, 3596, 3596).boundary)
    );
    let requested = 4000_f64.powi(2) * 200. * 0.02;
    assert!((0.95..1.05).contains(&(volume(plan[0].moves()) / requested)));
}

#[test]
fn concentric_does_not_extrude_a_bridge_where_an_inset_splits_at_a_neck() {
    let boundary = [
        (0, 0),
        (6000, 0),
        (6000, 2600),
        (10_000, 2600),
        (10_000, 0),
        (16_000, 0),
        (16_000, 6000),
        (10_000, 6000),
        (10_000, 3400),
        (6000, 3400),
        (6000, 6000),
        (0, 6000),
    ]
    .into_iter()
    .map(|(x, y)| point(x, y))
    .collect();
    let layers = [remaining(
        0,
        vec![Region {
            boundary,
            holes: vec![],
        }],
    )];
    let plan = finish(&layers, options(InfillPattern::Concentric, 40)).unwrap();
    assert_eq!(plan[0].paths.len(), 6);
    for (pair, inset) in plan[0]
        .paths
        .as_chunks::<2>()
        .0
        .iter()
        .zip([500, 1500, 2500])
    {
        let [left, right] = [0, 1].map(|i| {
            let Path::Closed(points) = &pair[i].line.path else {
                panic!("expected a loop")
            };
            points
        });
        assert_eq!(left[0], point(inset, inset));
        assert!(left.iter().all(|p| p.x.0 < 8000));
        assert!(right.iter().all(|p| p.x.0 > 8000));
    }
}

#[test]
fn narrow_rectangles_fill_along_the_strip_at_partial_flow_on_either_layer() {
    let layers = [
        remaining(0, vec![rect(0, 0, 500, 8000)]),
        remaining(1, vec![rect(0, 0, 8000, 700)]),
    ];
    let plan = finish(&layers, options(InfillPattern::Rectilinear, 25)).unwrap();
    let a: Vec<_> = plan[0].moves().collect();
    let b: Vec<_> = plan[1].moves().collect();
    assert_eq!(
        a,
        [ExtrusionMove {
            role: Role::SparseInfill,
            from: point(250, 0),
            to: point(250, 8000),
            width: Microns(500),
            flow: Flow(25_000),
        }]
    );
    assert_eq!(
        b.iter().map(|m| (m.from, m.to, m.flow)).collect::<Vec<_>>(),
        [
            (point(0, 175), point(8000, 175), Flow(17_500)),
            (point(0, 525), point(8000, 525), Flow(17_500)),
        ]
    );
}

#[test]
fn promotion_uses_each_pockets_net_area_and_leaves_exact_equality_sparse() {
    let mut ring = rect(0, 0, 10_000, 10_000);
    ring.holes = vec![window(1000, 1000, 8000, 8000)]; // 36 mm², not 100.
    let layers = [remaining(
        0,
        vec![
            ring,
            rect(12_000, 0, 6000, 6000),
            rect(20_000, 0, 5000, 5000),
        ],
    )];
    let mut settings = options(InfillPattern::Rectilinear, 40);
    settings.minimum_sparse_area = 36_000_000;
    let roles = |settings| {
        let plan = finish(&layers, settings).unwrap();
        let moves: Vec<_> = plan[0].moves().collect();
        [0..10_000, 12_000..18_000, 20_000..25_000].map(|range| {
            let roles: Vec<_> = moves
                .iter()
                .filter(|m| range.contains(&m.from.x.0))
                .map(|m| m.role)
                .collect();
            assert!(!roles.is_empty());
            assert!(roles.iter().all(|r| *r == roles[0]));
            roles[0]
        })
    };
    use Role::{InternalSolid as Solid, SparseInfill as Sparse};
    assert_eq!(roles(settings), [Sparse, Sparse, Solid]);
    settings.minimum_sparse_area += 1;
    assert_eq!(roles(settings), [Solid, Solid, Solid]);
    settings.minimum_sparse_area = 0;
    assert_eq!(roles(settings), [Sparse, Sparse, Sparse]);
}
