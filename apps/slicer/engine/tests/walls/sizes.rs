//! Repeated layers of real-size organisers. The cells share thin dividers.

use super::{layer, plan};
use crate::fixtures::{point, rectangle};
use slicer_engine::{Extrusion, Microns, Path, Region, WallSettings};
use std::collections::BTreeSet;

fn grid(n: i32, cell: i32, thickness: i32) -> Region {
    let mut holes = Vec::new();
    for i in 0..n {
        for j in 0..n {
            let mut hole = rectangle(thickness + i * cell, thickness + j * cell, cell - thickness);
            hole.reverse();
            hole.rotate_right(1);
            holes.push(hole.to_vec());
        }
    }
    Region {
        boundary: rectangle(0, 0, n * cell + thickness).to_vec(),
        holes,
    }
}

fn stack(n: i32, cell: i32, thickness: i32, count: i32) {
    let part = grid(n, cell, thickness);
    let input: Vec<_> = (0..count)
        .map(|i| {
            let mut section = layer(vec![Region {
                boundary: part.boundary.clone(),
                holes: part.holes.clone(),
            }]);
            section.bottom = Microns(i * 200);
            section.top = Microns((i + 1) * 200);
            section
        })
        .collect();
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let result = plan(&input, settings).unwrap();
    assert_eq!(result.layers.len(), input.len());
    assert!(result.details.is_empty());
    // A grid has n+1 rows and columns, n spans per row or column. The
    // four outside corners are bends, not breaks between paths.
    let expected = if thickness == 800 {
        n * n + 1
    } else {
        2 * n * (n + 1) - 4
    };
    for (section, output) in input.iter().zip(&result.layers) {
        assert_eq!((output.bottom, output.top), (section.bottom, section.top));
        assert_eq!(output.walls.len(), usize::try_from(expected).unwrap());
        assert!(output.interior.is_empty());
    }
    let paths = &result.layers[0].walls;
    if thickness == 800 {
        for line in paths.iter() {
            assert!(matches!(line.path, Path::Closed(_)));
            assert_eq!(line.widths, [Microns(400); 4]);
            assert_eq!(line.segments().last().unwrap().1, line.path.points()[0]);
        }
    } else {
        check_branches(paths, n, cell, thickness);
    }
}

fn check_branches(paths: &[Extrusion], n: i32, cell: i32, thickness: i32) {
    // A stop belongs only at a T or cross, not at a bend or sample.
    let at = |x, y| point(x * cell + thickness / 2, y * cell + thickness / 2);
    // Each straight span must cross the midpoint of its cell at the
    // specified width. At the junction the disc can grow and the path
    // can curve, so counting all chords as full cells would be wrong.
    let mut expected = BTreeSet::new();
    for i in 0..=n {
        for j in 0..n {
            let p = at(i, j);
            expected.insert(point(p.x.0, p.y.0 + cell / 2));
            let q = at(j, i);
            expected.insert(point(q.x.0 + cell / 2, q.y.0));
        }
    }
    let corners = [at(0, 0), at(n, 0), at(0, n), at(n, n)];
    for line in paths {
        let Path::Open(points) = &line.path else {
            panic!("unexpected loop")
        };
        assert!(!corners.contains(&points[0]));
        assert!(!corners.contains(points.last().unwrap()));
        assert_eq!(line.widths.len() + 1, points.len());
        let mut crossed = 0;
        for (a, b, w) in line.segments() {
            if a.x.0.abs_diff(b.x.0).max(a.y.0.abs_diff(b.y.0)) < u32::try_from(cell / 2).unwrap() {
                continue;
            }
            assert_eq!(w, Microns(thickness));
            assert!(a.x == b.x || a.y == b.y);
            assert!(expected.remove(&point((a.x.0 + b.x.0) / 2, (a.y.0 + b.y.0) / 2)));
            crossed += 1;
        }
        assert!((1..=2).contains(&crossed));
    }
    assert!(expected.is_empty());
}

#[test]
fn organiser_200_single() {
    stack(4, 50_000, 600, 250);
}

#[test]
fn organiser_200_paired() {
    stack(4, 50_000, 800, 250);
}

#[test]
fn small_grid_60() {
    stack(12, 5000, 500, 250);
}

#[test]
fn organiser_60() {
    stack(4, 15_000, 600, 250);
}

#[test]
fn box_80() {
    stack(2, 40_000, 600, 250);
}

#[test]
fn tall_grid_200() {
    stack(40, 5000, 500, 500);
}
