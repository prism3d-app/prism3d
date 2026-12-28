//! Compare complete layers, not just the axis, before and after rotation.

use super::{layer, plan};
use crate::fixtures::point;
use num_traits::ToPrimitive;
use slicer_engine::{Microns, Point, Region, WallLayer, WallSettings};

fn xy(x: f64, y: f64) -> Point {
    point(x.round().to_i32().unwrap(), y.round().to_i32().unwrap())
}

fn square(x: i32, y: i32, side: i32, radius: i32) -> Vec<Point> {
    let a = radius;
    let b = side - radius;
    let mut out = Vec::new();
    for (i, (cx, cy)) in [(b, b), (a, b), (a, a), (b, a)].into_iter().enumerate() {
        for j in 0..=8 {
            let t = (i.to_f64().unwrap() + f64::from(j) / 8.) * std::f64::consts::FRAC_PI_2;
            out.push(xy(
                f64::from(x + cx) + f64::from(radius) * t.cos(),
                f64::from(y + cy) + f64::from(radius) * t.sin(),
            ));
        }
    }
    out.dedup();
    out
}

fn organiser(pitch: i32, radius: i32) -> Region {
    let mut holes = Vec::new();
    for i in 0..4 {
        for j in 0..4 {
            let mut hole = square(i * pitch + 600, j * pitch + 600, pitch - 600, radius);
            hole.reverse();
            holes.push(hole);
        }
    }
    let corner = if radius == 0 { 0 } else { radius + 600 };
    Region {
        boundary: square(0, 0, 4 * pitch + 600, corner),
        holes,
    }
}

fn comb(n: i32, pitch: f64) -> Region {
    let r = (pitch - 600.) / 3f64.sqrt();
    let row = pitch * 3f64.sqrt() / 2.;
    let hx = pitch * (f64::from(n) + 0.5) + 1200.;
    let hy = row * f64::from(n - 1) + 1.16 * pitch + 1200.;
    let mut holes = Vec::new();
    for i in 0..n {
        for j in 0..n {
            let cx = 600. + pitch * (f64::from(i) + f64::from(1 + j % 2) * 0.5);
            let cy = 600. + pitch * 0.58 + f64::from(j) * row;
            holes.push(
                (0..6)
                    .rev()
                    .map(|k| {
                        let angle = f64::from(k * 60 + 30).to_radians();
                        xy(cx + r * angle.cos(), cy + r * angle.sin())
                    })
                    .collect(),
            );
        }
    }
    Region {
        boundary: vec![point(0, 0), xy(hx, 0.), xy(hx, hy), xy(0., hy)],
        holes,
    }
}

fn turn(region: &Region, degrees: f64) -> Region {
    let (s, c) = degrees.to_radians().sin_cos();
    let rotate = |ring: &Vec<Point>| {
        let mut points: Vec<_> = ring
            .iter()
            .map(|p| {
                let (x, y) = (f64::from(p.x.0), f64::from(p.y.0));
                xy(x * c - y * s, x * s + y * c)
            })
            .collect();
        let i = points.iter().enumerate().min_by_key(|(_, p)| *p).unwrap().0;
        points.rotate_left(i);
        points
    };
    let mut holes: Vec<_> = region.holes.iter().map(rotate).collect();
    holes.sort();
    Region {
        boundary: rotate(&region.boundary),
        holes,
    }
}

fn area(l: &WallLayer) -> f64 {
    let bead = l
        .walls
        .iter()
        .flat_map(|w| w.segments())
        .map(|(a, b, w)| f64::from(a.x.0 - b.x.0).hypot(f64::from(a.y.0 - b.y.0)) * f64::from(w.0))
        .sum::<f64>();
    let interior = l
        .interior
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
        .sum::<f64>();
    (bead + interior) / 1e6
}

fn check(shape: Region) {
    let options = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let baseline = plan(&[layer(vec![turn(&shape, 0.)])], options).unwrap();
    assert!(baseline.details.is_empty());
    let reference = area(&baseline.layers[0]);
    let paths = baseline.layers[0].walls.len();
    for (angle, twist) in [(10., false), (37., false), (10., true), (37., true)] {
        // The debug suite still exercises reuse and non-reuse. In release
        // walk every layer of a 50 mm part, including all 250 twist angles.
        let count = if cfg!(debug_assertions) && twist {
            3
        } else {
            250
        };
        let input: Vec<_> = (0..count)
            .map(|i| {
                let degrees = if twist {
                    angle + f64::from(i) * 0.1
                } else {
                    angle
                };
                let mut section = layer(vec![turn(&shape, degrees)]);
                section.bottom = Microns(i * 200);
                section.top = Microns((i + 1) * 200);
                section
            })
            .collect();
        let plan = plan(&input, options).unwrap();
        assert_eq!(plan.layers.len(), input.len());
        assert!(
            plan.details.is_empty(),
            "{angle} twist {twist}: {} details, first {:?}",
            plan.details.len(),
            plan.details.first()
        );
        let mut min = usize::MAX;
        let mut max = 0;
        let mut change = 0.0_f64;
        for l in &plan.layers {
            let error = (area(l) / reference - 1.).abs();
            change = change.max(error);
            min = min.min(l.walls.len());
            max = max.max(l.walls.len());
            assert!(error < 0.02, "at {:?} area changed by {error}", l.top);
            assert!(
                l.walls.len().abs_diff(paths) <= 2 + paths / 50,
                "at {:?} got {} paths, expected about {paths}",
                l.top,
                l.walls.len()
            );
        }
        eprintln!(
            "angle {angle} twist {twist}: {count} layers {min}..{max} paths, max area change {:.4}%",
            change * 100.
        );
    }
}

#[test]
fn large_organiser() {
    check(organiser(50000, 0));
}
#[test]
fn small_organiser() {
    check(organiser(15000, 0));
}
#[test]
fn rounded_organiser() {
    check(organiser(15000, 2000));
}

#[test]
fn rounded_junctions_only_pass_printable_pockets_to_fill() {
    let settings = WallSettings::try_new(Microns(400), Microns(420), 2).unwrap();
    let output = plan(&[layer(vec![organiser(15000, 2000)])], settings).unwrap();
    let interiors = &output.layers[0].interior;
    // A 4×4 tray has nine four-way junctions. Each should fit at least
    // one 0.34 mm bead; the shallower tees should leave no fill slivers.
    assert_eq!(interiors.len(), 9);
    for pocket in interiors.iter() {
        assert!(pocket.holes.is_empty());
        let ring = &pocket.boundary;
        let mid = |v: Vec<i32>| (v.iter().min().unwrap() + v.iter().max().unwrap()) / 2;
        let x = mid(ring.iter().map(|p| p.x.0).collect());
        let y = mid(ring.iter().map(|p| p.y.0).collect());
        for (a, b) in ring.iter().zip(ring.iter().cycle().skip(1)) {
            let dx = f64::from(b.x.0 - a.x.0);
            let dy = f64::from(b.y.0 - a.y.0);
            let cross = dx * f64::from(y - a.y.0) - dy * f64::from(x - a.x.0);
            assert!(cross >= 170. * dx.hypot(dy));
        }
    }
}
#[test]
fn large_rounded_organiser() {
    check(organiser(50000, 3000));
}

#[test]
fn touching_islands_do_not_connect_their_centre_lines() {
    let first = super::rib(0, 0, 600);
    let second = super::rib(5000, 600, 600);
    let plan = plan(&[layer(vec![first, second])], super::settings()).unwrap();
    assert!(plan.details.is_empty());
    let walls = &plan.layers[0].walls;
    assert_eq!(walls.len(), 2);
    assert!(
        walls[0]
            .path
            .points()
            .iter()
            .all(|p| p.y.0.abs_diff(300) <= 1)
    );
    assert!(
        walls[1]
            .path
            .points()
            .iter()
            .all(|p| p.y.0.abs_diff(900) <= 1)
    );
}
#[test]
fn small_honeycomb() {
    check(comb(8, 7500.));
}
#[test]
fn large_honeycomb() {
    check(comb(20, 10000.));
}
