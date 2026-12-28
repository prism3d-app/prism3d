mod coverage;
mod surfaces;

use super::{HEIGHTS, block, point, rectangle, run, slice};
use slicer_engine::{
    Extrusion, Microns, Point, Region, Role, Section, ShellDepth, SolidError, SolidLayer,
    SolidSettings, WallLayer, WallSettings, solids, walls,
};
use std::ops::ControlFlow;

fn settings(top: u16, bottom: u16) -> SolidSettings {
    SolidSettings {
        top: ShellDepth {
            layers: top,
            minimum: Microns(0),
        },
        bottom: ShellDepth {
            layers: bottom,
            minimum: Microns(0),
        },
        beads: WallSettings::try_new(Microns(400), Microns(420), 2).unwrap(),
    }
}

fn square(x: i32, y: i32, size: i32) -> Region {
    Region {
        boundary: rectangle(x, y, size).to_vec(),
        holes: vec![],
    }
}

fn stack(regions: impl IntoIterator<Item = Vec<Region>>) -> Vec<Section> {
    regions
        .into_iter()
        .enumerate()
        .map(|(i, regions)| {
            let z = i32::try_from(i).unwrap() * 200;
            Section {
                bottom: Microns(z),
                top: Microns(z + 200),
                regions,
                warnings: vec![],
            }
        })
        .collect()
}

fn place(input: &[Section], settings: SolidSettings) -> Vec<WallLayer> {
    run(walls(input, settings.beads, async |_| {
        ControlFlow::Continue(())
    }))
    .unwrap()
    .layers
}

fn plan(input: &[Section], settings: SolidSettings) -> Vec<SolidLayer> {
    run(solids(
        input,
        &place(input, settings),
        settings,
        async |_| ControlFlow::Continue(()),
    ))
    .unwrap()
}

fn area(regions: &[Region]) -> f64 {
    regions
        .iter()
        .flat_map(|r| std::iter::once(&r.boundary).chain(&r.holes))
        .map(|r| {
            r.iter()
                .zip(r.iter().cycle().skip(1))
                .map(|(a, b)| {
                    f64::from(a.x.0) * f64::from(b.y.0) - f64::from(b.x.0) * f64::from(a.y.0)
                })
                .sum::<f64>()
                / 2.
        })
        .sum()
}

fn material(lines: &[Extrusion]) -> f64 {
    lines
        .iter()
        .flat_map(Extrusion::segments)
        .map(|(a, b, w)| {
            let length = f64::from(a.x.0 - b.x.0).hypot(f64::from(a.y.0 - b.y.0));
            length * f64::from(w.0)
        })
        .sum()
}

fn roles(layers: &[SolidLayer]) -> Vec<Option<Role>> {
    layers
        .iter()
        .map(|l| {
            let role = l.lines.first().map(|p| p.role);
            assert!(l.lines.iter().all(|p| Some(p.role) == role));
            role
        })
        .collect()
}

#[test]
fn actual_heights_can_extend_both_faces_but_never_reenable_zero() {
    let mut input = slice(&block(0, 0, 12000, 1800), HEIGHTS).unwrap();
    for (i, s) in input.iter_mut().enumerate() {
        s.bottom.0 += if i == 0 { 0 } else { 100 };
        s.top.0 += 100;
    }
    let mut options = settings(1, 1);
    options.top.minimum = Microns(500);
    options.bottom.minimum = Microns(500);
    let result = plan(&input, options);
    use Role::{Bottom, InternalSolid as I, Top};
    assert_eq!(
        roles(&result),
        [
            Some(Bottom),
            Some(I),
            None,
            None,
            None,
            None,
            Some(I),
            Some(I),
            Some(Top)
        ]
    );
    assert_eq!(result, plan(&input, options));
    options.top.layers = 0;
    let open = plan(&input, options);
    assert_eq!(
        roles(&open),
        [
            Some(Bottom),
            Some(I),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ]
    );
    assert!(open.iter().all(|l| l.exposed_top.is_empty()));
    options.bottom.layers = 0;
    assert!(
        plan(&input, options)
            .iter()
            .all(|s| s.lines.is_empty() && !s.interior.is_empty())
    );
}

#[test]
fn overlapping_shells_are_solid_once_including_a_one_layer_plate() {
    for n in [1, 2, 3, 5] {
        let input = stack((0..n).map(|_| vec![square(-2500, 1000, 12000)]));
        let options = settings(3, 3);
        let walls = place(&input, options);
        let result = plan(&input, options);
        for (i, l) in result.iter().enumerate() {
            assert!(l.interior.is_empty());
            assert_eq!(l.solid, walls[i].interior.as_ref());
            assert_eq!(material(&l.lines) + material(&walls[i].walls), 144_000_000.);
            let expected = if i + 1 == n {
                Role::Top
            } else if i == 0 {
                Role::Bottom
            } else {
                Role::InternalSolid
            };
            assert!(l.lines.iter().all(|p| p.role == expected));
        }
    }
}

#[test]
fn an_island_can_end_while_the_one_next_to_it_continues() {
    let input = stack((0..6).map(|i| {
        let mut islands = vec![square(0, 0, 10000)];
        if i < 3 {
            islands.push(square(15000, 0, 10000));
        }
        islands
    }));
    let result = plan(&input, settings(2, 0));
    assert_eq!(result[2].exposed_top, [square(15840, 840, 8320)]);
    assert_eq!(result[1].solid, result[2].exposed_top);
    assert!(result[1].exposed_top.is_empty());
    assert_eq!(result[2].interior, [square(840, 840, 8320)]);
    assert_eq!(
        roles(&result),
        [
            None,
            Some(Role::InternalSolid),
            Some(Role::Top),
            None,
            Some(Role::InternalSolid),
            Some(Role::Top)
        ]
    );
}

fn hole(size: i32) -> Vec<Point> {
    let mut void = rectangle(-size / 2, -size / 2, size).to_vec();
    void.reverse();
    void
}

#[test]
fn a_pocket_opens_and_closes_inside_the_shell_depth() {
    let input = stack((0..12).map(|i| {
        let mut island = square(-10000, -10000, 20000);
        if (5..7).contains(&i) {
            island.holes.push(hole(6000));
        }
        vec![island]
    }));
    let options = settings(3, 3);
    let result = plan(&input, options);
    assert_eq!(area(&result[4].exposed_top), 36_000_000.);
    assert_eq!(area(&result[7].exposed_bottom), 36_000_000.);
    for i in [3, 4, 7, 8] {
        let l = &result[i];
        assert_eq!(area(&l.solid), 7680. * 7680.);
        let ratio = material(&l.lines) / area(&l.solid);
        assert!((0.97..=1.03).contains(&ratio), "layer {i} ratio {ratio}");
    }
    for l in &result[5..7] {
        assert!(l.lines.is_empty());
        assert_eq!(l.interior[0].holes.len(), 1);
    }
}

#[test]
fn narrow_strips_print_lengthwise_even_on_the_transverse_layer() {
    for width in [340, 500, 679, 680, 800] {
        let input = stack((0..2).map(|_| {
            vec![Region {
                boundary: vec![
                    point(0, 0),
                    point(40000, 0),
                    point(40000, 1680 + width),
                    point(0, 1680 + width),
                ],
                holes: vec![],
            }]
        }));
        for l in plan(&input, settings(2, 2)) {
            let long = l
                .lines
                .iter()
                .flat_map(Extrusion::segments)
                .filter(|(a, b, _)| a.x.0.abs_diff(b.x.0) > 37000)
                .count();
            assert_eq!(long, if width < 680 { 1 } else { 2 });
            assert!(l.lines.len() <= 2);
            assert!((0.97..=1.03).contains(&(material(&l.lines) / area(&l.solid))));
        }
    }
}

#[test]
fn cancellation_and_bad_layers_never_return_a_partial_plan() {
    let mut input = stack([vec![square(0, 0, 200000)]]);
    let mut options = settings(3, 3);
    let layers = place(&input, options);
    for stop in [0, 1] {
        let result = run(solids(&input, &layers, options, async |progress| {
            if progress
                == (slicer_engine::Progress::Layers {
                    done: stop,
                    total: 1,
                })
            {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        }));
        assert_eq!(result, Err(SolidError::Cancelled));
    }
    let attempt = |s: &[Section], options| {
        run(solids(s, &layers, options, async |_| {
            ControlFlow::Continue(())
        }))
    };
    assert_eq!(
        material(&attempt(&input, options).unwrap()[0].lines),
        198320_f64.powi(2)
    );
    assert_eq!(attempt(&[], options), Err(SolidError::Mismatch));
    input[0].top.0 += 1;
    assert_eq!(attempt(&input, options), Err(SolidError::Mismatch));
    input[0].top.0 -= 1;
    input[0].regions[0].boundary.reverse();
    assert_eq!(attempt(&input, options), Err(SolidError::InvalidRegion(1)));
    input[0].regions[0].boundary.truncate(2);
    assert_eq!(attempt(&input, options), Err(SolidError::InvalidRegion(1)));
    options.top.minimum = Microns(-1);
    assert_eq!(attempt(&input, options), Err(SolidError::InvalidThickness));
}

#[test]
fn excessive_input_and_row_counts_stop_before_generating_paths() {
    let mut options = settings(1, 0);
    let mut input = stack([vec![square(-4000000, -4000000, 8000000)]]);
    let layers = place(&input, options);
    options.beads = WallSettings::try_new(Microns(100), Microns(100), 1).unwrap();
    let attempt = |input: &[Section]| {
        run(solids(input, &layers, options, async |_| {
            ControlFlow::Continue(())
        }))
    };
    assert_eq!(attempt(&input), Err(SolidError::Limit));
    input[0].regions[0].boundary = vec![point(0, 0); 65537];
    assert_eq!(attempt(&input), Err(SolidError::Limit));
}

#[test]
fn crossing_grids_are_bounded_before_intersection() {
    let strips = |vertical: bool| {
        (0..300)
            .map(|i| {
                let at = i * 5000;
                let (x, y, w, h) = if vertical {
                    (at, 0, 3000, 1500000)
                } else {
                    (0, at, 1500000, 3000)
                };
                Region {
                    boundary: vec![
                        point(x, y),
                        point(x + w, y),
                        point(x + w, y + h),
                        point(x, y + h),
                    ],
                    holes: vec![],
                }
            })
            .collect()
    };
    let input = stack([strips(false), strips(true)]);
    let options = settings(1, 0);
    let layers = place(&input, options);
    let result = run(solids(&input, &layers, options, async |_| {
        ControlFlow::Continue(())
    }));
    assert_eq!(
        result,
        Err(SolidError::Crossings(slicer_engine::Limit::Section))
    );
}

#[test]
fn an_impossible_width_profile_is_not_printed_out_of_range() {
    let mut options = settings(1, 0);
    options.beads = WallSettings::try_new(Microns(2000), Microns(4000), 1)
        .unwrap()
        .with_thresholds(Microns(100), Microns(4000))
        .unwrap();
    let input = stack([vec![square(0, 0, 13000)]]);
    let layers = place(&input, options);
    let result = run(solids(&input, &layers, options, async |_| {
        ControlFlow::Continue(())
    }));
    assert_eq!(
        result,
        Err(SolidError::Width {
            layer: 1,
            point: point(4000, 4000)
        })
    );
}
