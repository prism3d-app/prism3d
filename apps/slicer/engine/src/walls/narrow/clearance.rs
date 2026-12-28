//! Test the swept bead rather than just its centre point.

use super::{Budget, Extrusion, Path, Point, Region, WallError};

pub(super) fn fits(
    stroke: &Extrusion,
    owner: usize,
    islands: &[Region],
    accepted: &[Extrusion],
    budget: &mut Budget,
) -> Result<bool, WallError> {
    for (index, island) in islands.iter().enumerate() {
        let rings = island.rings().skip(usize::from(owner == index));
        for ring in rings {
            // Contact with a hole boundary is allowed, but not intrusion.
            let clearance = stroke.width.0 + i32::from(index != owner);
            if too_close(&stroke.path, ring, true, clearance, budget)? {
                return Ok(false);
            }
        }
    }
    for other in accepted {
        let separation = stroke.width.0 + other.width.0 + 1;
        if too_close(
            &stroke.path,
            other.path.points(),
            matches!(other.path, Path::Closed(_)),
            separation,
            budget,
        )? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn edges(points: &[Point], closed: bool) -> impl Iterator<Item = (Point, Point)> + '_ {
    let ends = points
        .iter()
        .skip(1)
        .chain(points.iter().take(usize::from(closed)));
    points.iter().copied().zip(ends.copied())
}

fn too_close(
    path: &Path,
    points: &[Point],
    closed: bool,
    twice_distance: i32,
    budget: &mut Budget,
) -> Result<bool, WallError> {
    let cost = path
        .points()
        .len()
        .checked_mul(points.len())
        .ok_or(WallError::Limit)?;
    budget.work = budget.work.checked_add(cost).ok_or(WallError::Limit)?;
    if budget.work > 128_000_000 {
        return Err(WallError::Limit);
    }
    for (a, b) in edges(path.points(), matches!(path, Path::Closed(_))) {
        for (c, d) in edges(points, closed) {
            if crosses(a, b, c, d) && crosses(c, d, a, b) {
                return Ok(true);
            }
            if within(a, c, d, twice_distance)
                || within(b, c, d, twice_distance)
                || within(c, a, b, twice_distance)
                || within(d, a, b, twice_distance)
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn vector(a: Point, b: Point) -> (i128, i128) {
    (i128::from(b.x.0 - a.x.0), i128::from(b.y.0 - a.y.0))
}

fn crosses(a: Point, b: Point, c: Point, d: Point) -> bool {
    let (dx, dy) = vector(a, b);
    let side = |p| {
        let (x, y) = vector(a, p);
        (x * dy - y * dx).signum()
    };
    side(c) * side(d) < 0
}

fn within(p: Point, a: Point, b: Point, diameter: i32) -> bool {
    let (dx, dy) = vector(a, b);
    let (x, y) = vector(a, p);
    let len = dx * dx + dy * dy;
    let along = x * dx + y * dy;
    let limit = i128::from(diameter).pow(2);
    if along <= 0 {
        return 4 * (x * x + y * y) < limit;
    }
    if along >= len {
        return 4 * ((x - dx).pow(2) + (y - dy).pow(2)) < limit;
    }
    4 * (x * dy - y * dx).pow(2) < limit * len
}
