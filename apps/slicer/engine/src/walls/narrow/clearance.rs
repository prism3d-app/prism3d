//! Test the swept bead rather than just its centre point.

use i_overlay::i_float::int::rect::IntRect;

use super::{Budget, ControlFlow, Extrusion, Path, Point, Progress, Region, WallError};

pub(in crate::walls) struct Work<'a, F> {
    pub progress: Progress,
    pub budget: &'a mut Budget,
    pub checkpoint: &'a mut F,
}

impl<F: AsyncFnMut(Progress) -> ControlFlow<()>> Work<'_, F> {
    pub(super) async fn charge(&mut self, cost: usize) -> Result<(), WallError> {
        self.budget.charge(cost)?;
        self.budget.checkpoint(self.progress, self.checkpoint).await
    }
}

// Compare segment distances only when two footprints' bounding boxes meet.
fn bounds(points: &[Point], radius: i32) -> IntRect {
    let mut rect = IntRect::new(i32::MAX, i32::MIN, i32::MAX, i32::MIN);
    for p in points {
        rect.min_x = rect.min_x.min(p.x.0 - radius);
        rect.max_x = rect.max_x.max(p.x.0 + radius);
        rect.min_y = rect.min_y.min(p.y.0 - radius);
        rect.max_y = rect.max_y.max(p.y.0 + radius);
    }
    rect
}

fn bead(line: &Extrusion) -> IntRect {
    let maximum = line.widths.iter().map(|w| w.0).max().unwrap_or_default();
    bounds(line.path.points(), (maximum + 1) / 2)
}

pub(super) struct Clearance<'a> {
    islands: Vec<(IntRect, &'a Region)>,
    accepted: Vec<(Point, IntRect, &'a Extrusion)>,
}

impl<'a> Clearance<'a> {
    pub(super) fn new(islands: &'a [Region]) -> Self {
        Self {
            islands: islands
                .iter()
                .map(|region| (bounds(&region.boundary, 0), region))
                .collect(),
            accepted: Vec::new(),
        }
    }

    pub(super) fn keep(&mut self, feature: Point, stroke: &'a Extrusion) {
        self.accepted.push((feature, bead(stroke), stroke));
    }

    pub(super) async fn fits(
        &self,
        stroke: &Extrusion,
        owner: usize,
        feature: Point,
        work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    ) -> Result<bool, WallError> {
        let footprint = bead(stroke);
        work.charge(self.islands.len() + self.accepted.len())
            .await?;
        for (index, (rect, island)) in self.islands.iter().enumerate() {
            if !rect.is_intersect_border_include(&footprint) {
                continue;
            }
            // Contact with a hole boundary is allowed, but not intrusion.
            // Only minimum-width runs are submitted for widening.
            let clearance = stroke.widths[0].0 + i32::from(index != owner);
            let rings = island.rings().skip(usize::from(owner == index));
            if conflicts(&stroke.path, rings, clearance, work).await? {
                return Ok(false);
            }
        }
        for (source, rect, other) in &self.accepted {
            // Paths of a single connected feature must meet at junctions.
            // Hole clearance was checked independently above.
            if feature == *source || !rect.is_intersect_border_include(&footprint) {
                continue;
            }
            if beads_touch(stroke, other, work).await? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

async fn beads_touch(
    stroke: &Extrusion,
    other: &Extrusion,
    work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<bool, WallError> {
    for (a, b, width) in stroke.segments() {
        work.charge(other.widths.len()).await?;
        if other
            .segments()
            .any(|(c, d, w)| overlap(a, b, c, d, width.0 + w.0 + 1))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn conflicts<'a>(
    path: &Path,
    rings: impl Iterator<Item = &'a Vec<Point>>,
    clearance: i32,
    work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<bool, WallError> {
    for ring in rings {
        if too_close(path, ring, clearance, work).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn edges(points: &[Point], closed: bool) -> impl Iterator<Item = (Point, Point)> + '_ {
    let ends = points
        .iter()
        .skip(1)
        .chain(points.iter().take(usize::from(closed)));
    points.iter().copied().zip(ends.copied())
}

async fn too_close(
    path: &Path,
    points: &[Point],
    twice_distance: i32,
    work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<bool, WallError> {
    for (a, b) in edges(path.points(), matches!(path, Path::Closed(_))) {
        work.charge(points.len()).await?;
        for (c, d) in edges(points, true) {
            if overlap(a, b, c, d, twice_distance) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn overlap(a: Point, b: Point, c: Point, d: Point, twice_distance: i32) -> bool {
    (crosses(a, b, c, d) && crosses(c, d, a, b))
        || within(a, c, d, twice_distance)
        || within(b, c, d, twice_distance)
        || within(c, a, b, twice_distance)
        || within(d, a, b, twice_distance)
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
