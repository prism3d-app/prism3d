//! Original, generated models for both engine tests and slicer comparisons.
//! Coordinates are in micrometres. No file format or project defaults involved.

use slicer_engine::{Microns, Point, Triangle, Vertex};

pub fn point(x: i32, y: i32) -> Point {
    Point {
        x: Microns(x),
        y: Microns(y),
    }
}

pub fn vertex(xy: Point, z: i32) -> Vertex {
    Vertex { xy, z: Microns(z) }
}

pub fn rectangle(x: i32, y: i32, size: i32) -> [Point; 4] {
    [
        point(x, y),
        point(x + size, y),
        point(x + size, y + size),
        point(x, y + size),
    ]
}

pub fn quad(mesh: &mut Vec<Triangle>, [a, b, c, d]: [Vertex; 4]) {
    mesh.extend([Triangle([a, b, c]), Triangle([c, d, a])]);
}

pub fn solid(bottom: [Point; 4], top: [Point; 4], height: i32) -> Vec<Triangle> {
    let lower = bottom.map(|p| vertex(p, 0));
    let upper = top.map(|p| vertex(p, height));
    let mut mesh = Vec::new();
    for i in 0..4 {
        let j = (i + 1) % 4;
        quad(&mut mesh, [lower[i], lower[j], upper[j], upper[i]]);
    }
    quad(&mut mesh, [lower[3], lower[2], lower[1], lower[0]]);
    quad(&mut mesh, upper);
    mesh
}

pub fn block(x: i32, y: i32, size: i32, height: i32) -> Vec<Triangle> {
    let base = rectangle(x, y, size);
    solid(base, base, height)
}

pub fn square_tube() -> Vec<Triangle> {
    let outer = rectangle(0, 0, 20_000);
    let inner = rectangle(5000, 5000, 10_000);
    let mut mesh = Vec::new();
    for i in 0..4 {
        let j = (i + 1) % 4;
        let [a, b, c, d] = [outer[i], outer[j], inner[j], inner[i]];
        let [e, f, g, h] = [a, b, c, d].map(|p| vertex(p, 1000));
        let [a, b, c, d] = [a, b, c, d].map(|p| vertex(p, 0));
        quad(&mut mesh, [a, b, f, e]);
        quad(&mut mesh, [c, d, h, g]);
        quad(&mut mesh, [e, f, g, h]);
        quad(&mut mesh, [d, c, b, a]);
    }
    mesh
}

/// Rational quarter circles keep the fixture coordinates identical across targets.
pub fn radial(centre: Point, radius: i32, index: i32, sides: i32) -> Point {
    let quarter = sides / 4;
    let t = i64::from(index % quarter);
    let n = i64::from(quarter);
    let scale = |v| i32::try_from(i64::from(radius) * v / (n * n + t * t)).unwrap();
    let (x, y) = (scale(n * n - t * t), scale(2 * n * t));
    let (dx, dy) = match (index / quarter) % 4 {
        0 => (x, y),
        1 => (-y, x),
        2 => (-x, -y),
        _ => (y, -x),
    };
    point(centre.x.0 + dx, centre.y.0 + dy)
}

fn knurled(
    mesh: &mut Vec<Triangle>,
    centre: Point,
    sides: i32,
    rows: i32,
    step: i32,
    radius: impl Fn(i32, i32) -> i32,
) {
    let at = |i, row| vertex(radial(centre, radius(i, row), i, sides), row * step);
    for i in 0..sides {
        mesh.push(Triangle([vertex(centre, 0), at(i + 1, 0), at(i, 0)]));
        for row in 0..rows {
            quad(
                mesh,
                [
                    at(i, row),
                    at(i + 1, row),
                    at(i + 1, row + 1),
                    at(i, row + 1),
                ],
            );
        }
        mesh.push(Triangle([
            vertex(centre, rows * step),
            at(i, rows),
            at(i + 1, rows),
        ]));
    }
}

/// 100 mm high barrel with a bulging profile and staggered ridges.
pub fn textured_barrel() -> Vec<Triangle> {
    let mut mesh = Vec::with_capacity(2_050_048);
    knurled(
        &mut mesh,
        point(60_000, 60_000),
        1024,
        1000,
        100,
        |i, row| 50_000 - (row - 500).pow(2) / 25 + (i + row / 5) % 2 * 300,
    );
    mesh
}

/// A 200 mm tall, fluted column with a constant cross-section.
pub fn tall_column() -> Vec<Triangle> {
    let mut mesh = Vec::new();
    knurled(&mut mesh, point(40_000, 40_000), 768, 1, 200_000, |i, _| {
        30_000 + i % 2 * 400
    });
    mesh
}

/// One hundred 8 mm high toothed dials on 24 mm centres.
pub fn dial_plate() -> Vec<Triangle> {
    let mut mesh = Vec::new();
    for x in 0..10 {
        for y in 0..10 {
            let centre = point(12_000 + x * 24_000, 12_000 + y * 24_000);
            knurled(&mut mesh, centre, 128, 1, 8000, |i, _| 9000 + i % 2 * 750);
        }
    }
    mesh
}
