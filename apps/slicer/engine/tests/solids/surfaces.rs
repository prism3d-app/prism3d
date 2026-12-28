use super::*;
use crate::fixtures::{solid, square_tube};
use slicer_engine::{ExtrusionMove, Flow, LayerHeights, Path};

#[test]
fn each_side_takes_the_deeper_of_its_count_and_its_own_minimum() {
    let input = stack((0..10).map(|_| vec![square(0, 0, 12000)]));
    let mut options = settings(2, 3);
    options.top.minimum = Microns(601);
    options.bottom.minimum = Microns(300);
    let result = plan(&input, options);
    use Role::{Bottom, InternalSolid as I, Top};
    assert_eq!(
        roles(&result),
        [
            Some(Bottom),
            Some(I),
            Some(I),
            None,
            None,
            None,
            Some(I),
            Some(I),
            Some(I),
            Some(Top)
        ]
    );
    std::mem::swap(&mut options.top, &mut options.bottom);
    let result = plan(&input, options);
    assert_eq!(
        roles(&result),
        [
            Some(Bottom),
            Some(I),
            Some(I),
            Some(I),
            None,
            None,
            None,
            Some(I),
            Some(I),
            Some(Top)
        ]
    );
}

#[test]
fn opposed_ledges_get_separate_backing_and_keep_the_core_open() {
    let input = stack([
        vec![square(5000, 0, 20000)],
        vec![square(0, 0, 20000)],
        vec![square(-5000, 0, 20000)],
    ]);
    let layer = &plan(&input, settings(1, 1))[1];
    assert_eq!(area(&layer.exposed_bottom), 4160. * 18320.);
    assert_eq!(area(&layer.exposed_top), 4160. * 18320.);
    assert_eq!(area(&layer.interior), 8320. * 18320.);
    assert_eq!(material(&layer.lines), 10000. * 18320.);
    check_lines(layer);
    for m in layer.moves() {
        assert!(match m.role {
            Role::Bottom => m.from.x.0 < 5000,
            Role::Top => m.from.x.0 > 15000,
            Role::InternalSolid =>
                (5000..5840).contains(&m.from.x.0) || (14160..15000).contains(&m.from.x.0),
            Role::OuterWall
            | Role::InnerWall
            | Role::SparseInfill
            | Role::Ironing
            | Role::Skirt
            | Role::Support => {
                false
            }
        });
    }
}

#[test]
fn each_move_uses_its_own_width_and_actual_layer_height() {
    let sections = slice(
        &block(0, 0, 2521, 500),
        LayerHeights {
            first: Microns(300),
            ..HEIGHTS
        },
    )
    .unwrap();
    let result = plan(&sections, settings(1, 1));
    let stroke = |role, from, to, width, flow| ExtrusionMove {
        role,
        from,
        to,
        width: Microns(width),
        flow: Flow(flow),
    };
    assert_eq!(
        result[0].moves().collect::<Vec<_>>(),
        [
            stroke(
                Role::Bottom,
                point(840, 1050),
                point(1681, 1050),
                420,
                126000
            ),
            stroke(
                Role::Bottom,
                point(840, 1471),
                point(1681, 1471),
                421,
                126300
            ),
        ]
    );
    assert_eq!(
        result[1].moves().collect::<Vec<_>>(),
        [
            stroke(Role::Top, point(1050, 840), point(1050, 1681), 420, 84000),
            stroke(Role::Top, point(1471, 840), point(1471, 1681), 421, 84200),
        ]
    );
}

fn check_lines(layer: &SolidLayer) {
    assert!(!layer.lines.is_empty());
    for line in &layer.lines {
        let points = line.path.points();
        assert_ne!(points.first(), points.last());
        let open = matches!(line.path, Path::Open(_));
        assert_eq!(line.widths.len(), points.len() - usize::from(open));
        for (a, b, w) in line.segments() {
            assert_ne!(a, b);
            assert!((340..=679).contains(&w.0), "{w:?} at {a:?}");
        }
    }
}

#[test]
fn multiple_openings_split_each_transverse_row_without_connecting_travel() {
    let mut plate = square(-20000, -20000, 40000);
    for centre in [-8000, 8000] {
        let mut cut = rectangle(centre - 2000, -2000, 4000);
        cut.reverse();
        plate.holes.push(cut.to_vec());
    }
    let input = stack([vec![plate.clone()], vec![plate]]);
    let result = plan(&input, settings(1, 1));
    for layer in &result {
        check_lines(layer);
        assert_eq!(layer.solid[0].holes.len(), 2);
        for m in layer.moves() {
            for centre in [-8000, 8000] {
                let r = (m.width.0 + 1) / 2;
                assert!(
                    m.from.x.0.max(m.to.x.0) + r <= centre - 2000
                        || m.from.x.0.min(m.to.x.0) - r >= centre + 2000
                        || m.from.y.0.max(m.to.y.0) + r <= -2000
                        || m.from.y.0.min(m.to.y.0) - r >= 2000
                );
            }
        }
    }
    let runs = result[0]
        .moves()
        .filter(|m| m.from.y.0.abs() < 2000)
        .map(|m| (m.from.x.0, m.to.x.0))
        .collect::<Vec<_>>();
    assert!(!runs.is_empty());
    for row in runs.chunks(3) {
        assert_eq!(row, [(-19160, -10840), (-5160, 5160), (10840, 19160)]);
    }
}

#[test]
fn oblique_narrow_bands_follow_their_length() {
    let rib = Region {
        boundary: vec![
            point(0, 0),
            point(32000, 24000),
            point(30680, 25760),
            point(-1320, 1760),
        ],
        holes: vec![],
    };
    let input = stack([vec![rib.clone()], vec![rib]]);
    for layer in plan(&input, settings(1, 1)) {
        check_lines(&layer);
        assert_eq!(layer.lines.len(), 1);
        assert!((0.97..=1.03).contains(&(material(&layer.lines) / area(&layer.solid))));
    }
}

#[test]
fn through_hole_stays_open_in_every_pass_regardless_of_facet_order() {
    let mut mesh = square_tube();
    let options = settings(3, 3);
    let result = plan(&slice(&mesh, HEIGHTS).unwrap(), options);
    mesh.reverse();
    for face in &mut mesh {
        face.0.rotate_left(1);
    }
    assert_eq!(result, plan(&slice(&mesh, HEIGHTS).unwrap(), options));
    assert_eq!(result.len(), 5);
    for layer in result {
        check_lines(&layer);
        assert!(layer.interior.is_empty());
        assert_eq!(layer.solid[0].holes.len(), 1);
        // Rounding each closed path to a micron can shift its perimeter by four microns.
        assert!((material(&layer.lines) - 199_200_000.).abs() <= 4. * 3320.);
        for (a, b, w) in layer.lines.iter().flat_map(Extrusion::segments) {
            let outside =
                |x: i32, y: i32| x.max(y) + w.0 / 2 <= 4161 || x.min(y) - w.0 / 2 >= 15839;
            assert!(outside(a.x.0, b.x.0) || outside(a.y.0, b.y.0));
        }
    }
}

#[test]
fn short_and_long_terraces_fill_to_the_wall_even_below_one_pitch() {
    for width in [340, 420, 600, 680, 840] {
        let input = stack([vec![square(0, 0, 1680 + width)]]);
        let result = plan(&input, settings(1, 0));
        check_lines(&result[0]);
        assert_eq!(material(&result[0].lines), f64::from(width).powi(2));
    }
}

#[test]
fn a_sub_bead_exposure_borrows_from_its_backing_not_from_the_wall() {
    // The 1 mm step exposes 160 µm beyond the 840 µm of walls.
    for flipped in [false, true] {
        let mut pair = [vec![square(0, 0, 20000)], vec![square(0, 1000, 20000)]];
        if flipped {
            pair.reverse();
        }
        let input = stack(pair);
        let layer = &plan(
            &input,
            if flipped {
                settings(0, 1)
            } else {
                settings(1, 0)
            },
        )[usize::from(flipped)];
        check_lines(layer);
        let (face, role) = if flipped {
            (&layer.exposed_bottom, Role::Bottom)
        } else {
            (&layer.exposed_top, Role::Top)
        };
        assert_eq!(area(face), 18320. * 160.);
        assert_eq!(material(&layer.lines), 18320. * 1000.);
        assert!(layer.lines.iter().any(|line| line.role == role));
        assert!(
            layer
                .lines
                .iter()
                .any(|line| line.role == Role::InternalSolid)
        );
    }
}

#[test]
fn inclined_faces_are_backed_inward_for_their_own_count() {
    let large = rectangle(0, 0, 30000);
    let small = rectangle(5000, 5000, 20000);
    for (a, b, options, layer, thickness) in [
        (large, small, settings(2, 0), 0, 1000),
        (small, large, settings(0, 3), 9, 1500),
    ] {
        let sections = slice(&solid(a, b, 2000), HEIGHTS).unwrap();
        let layer = &plan(&sections, options)[layer];
        check_lines(layer);
        let span = 27820 - 2 * thickness;
        assert_eq!(
            layer.interior,
            [square(1090 + thickness, 1090 + thickness, span)]
        );
        assert_eq!(
            material(&layer.lines),
            27820_f64.powi(2) - f64::from(span).powi(2)
        );
        assert!(layer.exposed_top.is_empty() && layer.exposed_bottom.is_empty());
    }
}
