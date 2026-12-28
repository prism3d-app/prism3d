use super::*;
use crate::{HEIGHTS, block, fixtures::square_tube, slice};
use slicer_engine::{LayerHeights, Section, ShellDepth, SolidSettings, Triangle, solids, walls};

fn shells(sections: &[Section], beads: WallSettings, top: u16) -> Vec<SolidLayer> {
    let walls = run(walls(sections, beads, async |_| ControlFlow::Continue(()))).unwrap();
    let settings = SolidSettings {
        top: ShellDepth {
            layers: top,
            minimum: Microns(0),
        },
        bottom: ShellDepth {
            layers: 1,
            minimum: Microns(0),
        },
        beads,
    };
    run(solids(sections, &walls.layers, settings, async |_| {
        ControlFlow::Continue(())
    }))
    .unwrap()
}

#[test]
fn ironing_follows_exact_terrace_not_its_wider_solid_backing() {
    let sections = [0, 0, 0, 1000]
        .into_iter()
        .enumerate()
        .map(|(i, y)| {
            let bottom = i32::try_from(i).unwrap() * 200;
            Section {
                bottom: Microns(bottom),
                top: Microns(bottom + 200),
                regions: vec![rect(0, y, 20_000, 20_000)],
                warnings: vec![],
            }
        })
        .collect::<Vec<_>>();
    let mut settings = options(InfillPattern::Grid, 40);
    settings.beads = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let base = shells(&sections, settings.beads, 1);
    // Backing reaches under the next section. Only the 0.16 mm terrace is exposed.
    assert!(base[2].solid[0].boundary.iter().any(|p| p.y.0 > 1000));
    assert!(!base[2].interior.is_empty());
    let without = finish(&base, settings).unwrap();
    settings.ironing = true;
    let with = finish(&base, settings).unwrap();
    assert_eq!((with[2].bottom, with[2].top), (Microns(400), Microns(600)));
    let prefix = without[2].paths.len();
    assert_eq!(&with[2].paths[..prefix], without[2].paths);
    let ironing = with[2]
        .moves()
        .filter(|m| m.role == Role::Ironing)
        .collect::<Vec<_>>();
    assert_eq!(with[2].paths.len() - prefix, 183);
    assert_eq!(ironing.len(), 183);
    let expected = ExtrusionMove {
        role: Role::Ironing,
        from: point(900, 892),
        to: point(900, 948),
        width: Microns(100),
        flow: Flow(2000),
    };
    assert_eq!(ironing[0], expected);
    assert!(
        ironing
            .windows(2)
            .all(|w| w[1].from.x.0 - w[0].from.x.0 == 100)
    );
    assert!(
        with[3]
            .moves()
            .all(|m| m.role == Role::Ironing && m.from.y == m.to.y)
    );
}

#[test]
fn ironing_leaves_the_opening_empty_and_does_not_iron_buried_or_disabled_tops() {
    let sections = slice(&square_tube(), HEIGHTS).unwrap();
    let mut settings = options(InfillPattern::Concentric, 0);
    settings.ironing = true;
    let base = shells(&sections, settings.beads, 3);
    let with = finish(&base, settings).unwrap();
    assert!(base[2].moves().all(|m| m.role == Role::InternalSolid));
    assert!(with[..4].iter().all(|layer| layer.paths.is_empty()));
    assert_eq!(with[4].top, Microns(1000));
    let top = with[4].moves().collect::<Vec<_>>();
    assert_eq!(top.len(), 300);
    for m in top {
        assert_eq!(m.role, Role::Ironing);
        assert!(m.from.x == m.to.x && m.from.y < m.to.y);
        assert!(m.from.x.0 >= 850 && m.from.y.0 >= 850 && m.to.x.0 <= 19_150 && m.to.y.0 <= 19_150);
        assert!(
            m.from.x.0 <= 4150 || m.from.x.0 >= 15_850 || m.to.y.0 <= 4150 || m.from.y.0 >= 15_850
        );
    }
    let disabled = shells(&sections, settings.beads, 0);
    assert!(
        finish(&disabled, settings)
            .unwrap()
            .iter()
            .all(|layer| layer.paths.is_empty())
    );
}

#[test]
fn a_first_layer_finish_uses_its_actual_height_and_can_leave_subtrack_slivers_alone() {
    let mut base = remaining(0, vec![]);
    base.top = Microns(300);
    base.exposed_top = vec![rect(0, 0, 600, 2000), rect(4000, 0, 99, 2000)];
    base.solid.clone_from(&base.exposed_top);
    let mut settings = options(InfillPattern::Rectilinear, 0);
    settings.ironing = true;
    let result = finish(&[base], settings).unwrap();
    let moves: Vec<_> = result[0].moves().collect();
    assert_eq!(moves.len(), 5);
    assert!(moves.iter().all(|m| {
        m.role == Role::Ironing && m.flow == Flow(3000) && m.from.x.0 < 600 && m.to.x.0 < 600
    }));
}

fn ordered_signature(layers: &[InfillLayer]) -> u64 {
    let mut hash = 0_u64;
    let mut add = |n: i64| {
        for byte in n.to_le_bytes() {
            hash = hash.wrapping_mul(31).wrapping_add(u64::from(byte));
        }
    };
    for layer in layers {
        add(i64::from(layer.bottom.0));
        add(i64::from(layer.top.0));
        add(i64::try_from(layer.paths.len()).unwrap());
        for m in layer.moves() {
            for value in [m.from.x.0, m.from.y.0, m.to.x.0, m.to.y.0, m.width.0] {
                add(i64::from(value));
            }
            add(m.role as i64);
            add(m.flow.0);
        }
    }
    hash
}

#[test]
fn reversed_facets_and_rotated_starts_preserve_ordered_fill_and_ironing() {
    let mut mesh = square_tube();
    mesh.extend(block(-11_000, -2000, 9000, 1200));
    for Triangle(vertices) in &mut mesh {
        for vertex in vertices {
            let (x, y) = (vertex.xy.x.0, vertex.xy.y.0);
            vertex.xy = point((4 * x - 3 * y) / 5, (3 * x + 4 * y) / 5);
        }
    }
    let heights = LayerHeights {
        first: Microns(300),
        ..HEIGHTS
    };
    let a = slice(&mesh, heights).unwrap();
    mesh.reverse();
    mesh.iter_mut().for_each(|t| t.0.rotate_left(1));
    let b = slice(&mesh, heights).unwrap();
    for pattern in [
        InfillPattern::Rectilinear,
        InfillPattern::Grid,
        InfillPattern::Concentric,
    ] {
        let mut settings = options(pattern, 35);
        settings.ironing = true;
        let first = finish(&shells(&a, settings.beads, 2), settings).unwrap();
        let second = finish(&shells(&b, settings.beads, 2), settings).unwrap();
        assert_eq!(first, second);
        assert!(first[1].moves().any(|m| m.role == Role::SparseInfill));
        assert!(
            first
                .iter()
                .flat_map(InfillLayer::moves)
                .any(|m| m.role == Role::Ironing)
        );
        println!("{pattern:?}: {:016x}", ordered_signature(&first));
    }
}
