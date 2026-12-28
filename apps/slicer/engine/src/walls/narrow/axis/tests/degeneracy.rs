use super::super::{MAX_WORK, simplify::simplified};
use super::{Budget, Region, V, circle, components, diagram, dist, xy};
use crate::WallError;

#[test]
fn equidistant_contacts_meet_at_a_single_junction() {
    for n in [4, 6] {
        let step = std::f64::consts::TAU / f64::from(n);
        let mut boundary = vec![];
        for arm in 0..n {
            let angle = step * f64::from(arm);
            let (s, c) = angle.sin_cos();
            for side in [-300., 300.] {
                boundary.push(xy(3000. * c - side * s, 3000. * s + side * c));
            }
            let r = 300. / (step / 2.).sin();
            let (s, c) = (angle + step / 2.).sin_cos();
            boundary.push(xy(r * c, r * s));
        }
        let part = Region {
            boundary,
            holes: vec![],
        };
        let network = diagram(&part, 840., false, &mut Budget::default()).unwrap();
        assert_eq!(components(&network), 1);
        let arms = network
            .iter()
            .filter(|line| {
                let a = dist(line.a, V(0., 0.));
                let b = dist(line.b, V(0., 0.));
                a.min(b) < 2. && a.max(b) > 2.
            })
            .count();
        assert_eq!(arms, usize::try_from(n).unwrap());
    }
}

#[test]
fn micron_edges_and_repeated_collinear_vertices_do_not_split_a_long_taper() {
    let part = Region {
        boundary: vec![
            xy(0., 0.),
            xy(1., 0.),
            xy(1., 0.),
            xy(2., 0.),
            xy(9_999_999., 1.),
            xy(9_999_999., 601.),
            xy(0., 601.),
            xy(0., 0.),
        ],
        holes: vec![],
    };
    let lines = diagram(&part, 840., false, &mut Budget::default()).unwrap();
    assert_eq!(lines.len(), 1);
    assert!(dist(lines[0].a, lines[0].b) > 9_999_000.);
    for p in [lines[0].a, lines[0].b] {
        assert!((p.1 - 300.).abs() <= 1.);
    }
}

#[test]
fn a_shortcut_cannot_cross_or_erase_a_hole() {
    let part = Region {
        boundary: vec![
            xy(0., 0.),
            xy(500., -5.),
            xy(1000., 0.),
            xy(1000., 500.),
            xy(0., 500.),
        ],
        holes: vec![vec![
            xy(450., -2.),
            xy(450., 250.),
            xy(550., 250.),
            xy(550., -2.),
        ]],
    };
    let output = simplified(&part, &mut 0).unwrap();
    assert_eq!(output.len(), 9);
    assert!(output.iter().any(|e| e.a == V(500., -5.)));
}

#[test]
fn sharp_short_turn_is_not_a_redundant_vertex() {
    let part = Region {
        boundary: vec![
            xy(0., 0.),
            xy(2., 4.),
            xy(4., 0.),
            xy(100., 0.),
            xy(100., 100.),
            xy(0., 100.),
        ],
        holes: vec![],
    };
    let output = simplified(&part, &mut 0).unwrap();
    assert!(output.iter().any(|e| e.a == V(2., 4.)));
}

#[test]
fn exhausted_layer_reports_its_number_and_the_next_layer_starts_fresh() {
    let (boundary, holes) = circle(0.);
    let part = Region { boundary, holes };
    let mut budget = Budget {
        work: MAX_WORK,
        layer: 7,
        ..Budget::default()
    };
    assert_eq!(
        diagram(&part, 840., false, &mut budget).unwrap_err(),
        WallError::ComplexLayer(7)
    );
    let section = crate::Section {
        bottom: crate::Microns(1400),
        top: crate::Microns(1600),
        regions: vec![part],
        warnings: vec![],
    };
    budget.validate(&section, 8).unwrap();
    let lines = diagram(&section.regions[0], 840., false, &mut budget).unwrap();
    assert!(!lines.is_empty());
    assert!(budget.work < 100_000);
}
