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
    accepted: Vec<([Point; 2], IntRect, &'a Extrusion, bool)>,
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

    pub(super) fn keep(&mut self, feature: [Point; 2], stroke: &'a Extrusion, widened: bool) {
        self.accepted.push((feature, bead(stroke), stroke, widened));
    }

    pub(super) async fn fits(
        &self,
        stroke: &Extrusion,
        owner: usize,
        feature: [Point; 2],
        work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    ) -> Result<bool, WallError> {
        work.charge(self.islands.len() + self.accepted.len())
            .await?;
        Ok(!self.enters_gap(stroke, owner, work).await?
            && !self.competes(stroke, feature, work).await?)
    }

    async fn enters_gap(
        &self,
        stroke: &Extrusion,
        owner: usize,
        work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    ) -> Result<bool, WallError> {
        let footprint = bead(stroke);
        for (index, (rect, island)) in self.islands.iter().enumerate() {
            if rect.is_intersect_border_include(&footprint)
                && conflicts(stroke, island, index == owner, work).await?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn competes(
        &self,
        stroke: &Extrusion,
        feature: [Point; 2],
        work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    ) -> Result<bool, WallError> {
        let footprint = bead(stroke);
        for (source, rect, other, widened) in &self.accepted {
            // Adjacent sections must meet at junctions, but separate
            // widened ribs on one island still compete for the same gap.
            let adjacent = feature == *source
                || (!widened && source.iter().any(|p| feature.contains(p)))
                || joined(&stroke.path, &other.path);
            if !adjacent
                && rect.is_intersect_border_include(&footprint)
                && beads_touch(stroke, other, work).await?
            {
                return Ok(true);
            }
        }
        Ok(false)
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

fn joined(a: &Path, b: &Path) -> bool {
    let (a, b) = (a.points(), b.points());
    [a.first(), a.last()]
        .iter()
        .any(|p| *p == b.first() || *p == b.last())
}

async fn conflicts(
    stroke: &Extrusion,
    island: &Region,
    owner: bool,
    work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<bool, WallError> {
    // A uniform annulus is already offset away from its hole and
    // checked for exterior slots. Its centre can lie outside the shell.
    let keep_hole = owner && matches!(stroke.path, Path::Closed(_)) && island.holes.len() == 1;
    let clearance = stroke.widths[0].0 + i32::from(!keep_hole);
    for ring in island.rings().skip(usize::from(keep_hole)) {
        if too_close(&stroke.path, ring, clearance, owner && !keep_hole, work).await? {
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
    own: bool,
    work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<bool, WallError> {
    for (a, b) in edges(path.points(), matches!(path, Path::Closed(_))) {
        work.charge(points.len()).await?;
        for (i, (c, d)) in edges(points, true).enumerate() {
            if overlap(a, b, c, d, twice_distance)
                && (!own || faces_gap(a, b, points, i, twice_distance))
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

// Material lies left of every directed edge, including hole edges.
// The near wall of a gap may move; the far wall faces the centre
// from the right. Test the finite face, not its infinite extension
// around a shoulder where a rib joins a wider body.
fn faces_gap(a: Point, b: Point, ring: &[Point], i: usize, diameter: i32) -> bool {
    let n = ring.len();
    let (prev, c, d) = (ring[(i + n - 1) % n], ring[i], ring[(i + 1) % n]);
    faces(a, c, d, diameter)
        || faces(b, c, d, diameter)
        || (within(c, a, b, diameter) && corner_faces([prev, c, d], a, b))
}

fn faces(p: Point, c: Point, d: Point, diameter: i32) -> bool {
    let (dx, dy) = vector(c, d);
    let (x, y) = vector(c, p);
    let along = x * dx + y * dy;
    dx * y < dy * x && (0..=dx * dx + dy * dy).contains(&along) && within(p, c, d, diameter)
}

// Project the vertex onto the stroke. Keep the denominator so
// that a tangent bead is classified identically on both targets.
fn corner_faces([prev, c, d]: [Point; 3], a: Point, b: Point) -> bool {
    let (dx, dy) = vector(c, d);
    let (px, py) = vector(prev, c);
    let (x, y) = vector(c, a);
    let (u, v) = vector(a, b);
    let len = (u * u + v * v).max(1);
    let t = (-(x * u + y * v)).clamp(0, len);
    let (x, y) = (len * x + t * u, len * y + t * v);
    let along = x * dx + y * dy;
    (dx * y < dy * x && along >= 0 && along <= len * (dx * dx + dy * dy))
        || (px * dy > py * dx && x * px + y * py >= 0 && along <= 0)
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
