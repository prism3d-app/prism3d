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

/// A densely tessellated 64 × 64 × 50 mm block (513,024 triangles).
pub fn dense_block() -> Vec<Triangle> {
    let mut mesh = Vec::with_capacity(513_024);
    for i in 0..128 {
        let x = i * 500;
        for (a, b) in [
            (point(x, 0), point(x + 500, 0)),
            (point(64_000, x), point(64_000, x + 500)),
            (point(x + 500, 64_000), point(x, 64_000)),
            (point(0, x + 500), point(0, x)),
        ] {
            let centre = point(32_000, 32_000);
            mesh.push(Triangle([vertex(centre, 0), vertex(b, 0), vertex(a, 0)]));
            for row in 0..500 {
                let z = row * 100;
                quad(
                    &mut mesh,
                    [
                        vertex(a, z),
                        vertex(b, z),
                        vertex(b, z + 100),
                        vertex(a, z + 100),
                    ],
                );
            }
            mesh.push(Triangle([
                vertex(centre, 50_000),
                vertex(a, 50_000),
                vertex(b, 50_000),
            ]));
        }
    }
    mesh
}
