//! Clip parallel extrusion lines to an island, including all its voids.

use super::{Budget, SolidError, SolidLayer, allocate, check};
use crate::{
    Extrusion, Microns, Path, Point, Progress, Region, Role, WallSettings, polygon, walls,
};
use std::ops::ControlFlow;

#[derive(Clone, Copy)]
pub(crate) enum Axis {
    X,
    Y,
}

impl Axis {
    pub(crate) fn for_layer(index: usize) -> Self {
        if index.is_multiple_of(2) {
            Self::X
        } else {
            Self::Y
        }
    }

    fn along(self, p: Point) -> (i32, i32) {
        match self {
            Self::X => (p.x.0, p.y.0),
            Self::Y => (p.y.0, p.x.0),
        }
    }

    fn point(self, at: i32, row: i32) -> Point {
        let (x, y) = match self {
            Self::X => (at, row),
            Self::Y => (row, at),
        };
        Point {
            x: Microns(x),
            y: Microns(y),
        }
    }

    pub(crate) fn span(self, region: &Region) -> (i32, i32) {
        let coords = region.boundary.iter().map(|&p| self.along(p).1);
        (
            coords.clone().min().expect("validated boundary"),
            coords.max().expect("validated boundary"),
        )
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Pitch {
    pub(crate) width: Microns,
    pub(crate) step: i32,
}

impl Pitch {
    pub(crate) fn rows(self, span: i32) -> i32 {
        ((span + self.step - 1) / self.step).max(1)
    }
}

pub(crate) struct Hatch<'a, C> {
    pub(crate) done: usize,
    pub(crate) total: usize,
    pub(crate) budget: &'a mut Budget,
    pub(crate) checkpoint: &'a mut C,
}

pub(super) async fn fill(
    plan: &mut SolidLayer,
    beads: WallSettings,
    done: usize,
    total: usize,
    budget: &mut Budget,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<(), SolidError> {
    let axis = Axis::for_layer(done);
    // A surface pass may share width with backing. Keep the exact
    // exposure masks on the layer, but never print that backing again.
    let buried = polygon::difference(&plan.solid, &plan.exposed_top);
    let (top, buried) = allocate(&plan.solid, &plan.exposed_top, buried, beads, budget)?;
    let internal = polygon::difference(&buried, &plan.exposed_bottom);
    let (bottom, internal) = allocate(&buried, &plan.exposed_bottom, internal, beads, budget)?;
    let parts = [
        (Role::Top, &top),
        (Role::Bottom, &bottom),
        (Role::InternalSolid, &internal),
    ];
    let mut hatch = Hatch {
        done,
        total,
        budget,
        checkpoint,
    };
    for (role, region) in parts
        .into_iter()
        .flat_map(|(role, regions)| regions.iter().map(move |r| (role, r)))
    {
        hatch
            .dense(region, beads, axis, role, |line| plan.lines.push(line))
            .await?;
    }
    Ok(())
}

impl<C: AsyncFnMut(Progress) -> ControlFlow<()>> Hatch<'_, C> {
    pub(crate) async fn check(&mut self) -> Result<(), SolidError> {
        let progress = Progress::Layers {
            done: self.done,
            total: self.total,
        };
        check(progress, self.checkpoint).await
    }

    pub(crate) async fn dense(
        &mut self,
        region: &Region,
        beads: WallSettings,
        axis: Axis,
        role: Role,
        mut emit: impl FnMut(Extrusion),
    ) -> Result<(), SolidError> {
        self.check().await?;
        let direction = rectangle_axis(region, beads, axis);
        if direction.is_none() && self.strip(region, beads, role, &mut emit)? {
            return Ok(());
        }
        let axis = direction.unwrap_or(axis);
        let rows = bands(region, axis, beads, self.done + 1, self.budget)?;
        self.scan(region, axis, rows, role, emit).await
    }

    fn strip(
        &mut self,
        region: &Region,
        beads: WallSettings,
        role: Role,
        emit: &mut impl FnMut(Extrusion),
    ) -> Result<bool, SolidError> {
        let (strip, work) = walls::strip(region, role, beads, self.done + 1)?;
        self.budget.charge(work)?;
        let filled = !strip.is_empty();
        for stroke in strip {
            self.budget.path(stroke.path.points().len())?;
            emit(stroke);
        }
        Ok(filled)
    }

    pub(crate) async fn periodic(
        &mut self,
        region: &Region,
        axis: Axis,
        pitch: Pitch,
        role: Role,
        emit: impl FnMut(Extrusion),
    ) -> Result<(), SolidError> {
        let (low, high) = axis.span(region);
        let span = high - low;
        let count = pitch.rows(span);
        reserve_rows(count, self.budget)?;
        // Centre a fixed-pitch lattice in the usable span. A final partial
        // band moves the phase, not the pitch or the ordinary bead width.
        let first = low + (span - (count - 1) * pitch.step) / 2;
        let rows = (0..count)
            .map(|i| Row::new(first + i * pitch.step, pitch.width))
            .collect();
        self.scan(region, axis, rows, role, emit).await
    }

    // Unlike periodic infill, every layer shares the same phase. The caller
    // can match a support row to physically planned rows in the layer below.
    pub(crate) async fn aligned(
        &mut self,
        region: &Region,
        pitch: Pitch,
        role: Role,
        emit: impl FnMut(Extrusion),
    ) -> Result<(), SolidError> {
        let axis = Axis::X;
        let (low, high) = axis.span(region);
        let first = low + (-low).rem_euclid(pitch.step);
        if first >= high {
            return Ok(());
        }
        let count = (high - 1 - first) / pitch.step + 1;
        reserve_rows(count, self.budget)?;
        let rows = (0..count)
            .map(|i| Row::new(first + i * pitch.step, pitch.width))
            .collect();
        self.scan(region, axis, rows, role, emit).await
    }

    async fn scan(
        &mut self,
        region: &Region,
        axis: Axis,
        mut rows: Vec<Row>,
        role: Role,
        mut emit: impl FnMut(Extrusion),
    ) -> Result<(), SolidError> {
        self.budget.work(std::slice::from_ref(region))?;
        // A crossing is one end of a potential extrusion. Bound temporary
        // storage separately from the whole-stack work budget.
        const MAX_CROSSINGS: usize = 262_144;
        let mut remaining = MAX_CROSSINGS;
        for ring in region.rings() {
            self.scan_ring(ring, axis, &mut rows, &mut remaining)
                .await?;
        }
        for (i, row) in rows.iter_mut().enumerate() {
            if i.is_multiple_of(128) {
                self.check().await?;
            }
            row.crossings.sort_unstable();
            row.emit(axis, role, &mut emit, self.budget)?;
        }
        Ok(())
    }

    async fn scan_ring(
        &mut self,
        ring: &[Point],
        axis: Axis,
        rows: &mut [Row],
        remaining: &mut usize,
    ) -> Result<(), SolidError> {
        let mut a = ring[ring.len() - 1];
        for chunk in ring.chunks(128) {
            self.check().await?;
            for &b in chunk {
                cross(rows, axis.along(a), axis.along(b), remaining, self.budget)?;
                a = b;
            }
        }
        Ok(())
    }
}

// A centre line between rounded end caps loses a whole bead of length
// on short rectangles. Hatch these all the way to the two wall faces.
fn rectangle_axis(region: &Region, beads: WallSettings, default: Axis) -> Option<Axis> {
    let [a, b, c, d] = region.boundary.as_slice() else {
        return None;
    };
    if !region.holes.is_empty() || a.y != b.y || b.x != c.x || c.y != d.y || d.x != a.x {
        return None;
    }
    let (x, y) = (c.x.0 - a.x.0, c.y.0 - a.y.0);
    Some(if x.min(y) >= 2 * beads.width().0 {
        default
    } else if x < y {
        Axis::Y
    } else {
        Axis::X
    })
}

struct Row {
    at: i32,
    width: Microns,
    crossings: Vec<i32>,
}

impl Row {
    fn new(at: i32, width: Microns) -> Self {
        Self {
            at,
            width,
            crossings: Vec::new(),
        }
    }

    fn emit(
        &self,
        axis: Axis,
        role: Role,
        emit: &mut impl FnMut(Extrusion),
        budget: &mut Budget,
    ) -> Result<(), SolidError> {
        for pair in self.crossings.as_chunks::<2>().0 {
            if pair[0] == pair[1] {
                continue;
            }
            budget.path(2)?;
            let pts = pair.iter().map(|&x| axis.point(x, self.at)).collect();
            emit(Extrusion::uniform(role, Path::Open(pts), self.width));
        }
        Ok(())
    }
}

// Divide the entire span into adjacent bands. Use cumulative rounding so
// that the last partial pitch is shared, not filled with an overlapping row.
fn bands(
    region: &Region,
    axis: Axis,
    beads: WallSettings,
    layer: usize,
    budget: &mut Budget,
) -> Result<Vec<Row>, SolidError> {
    let (low, high) = axis.span(region);
    let span = high - low;
    let width = beads.width().0;
    let widest = beads.maximum_line().0;
    let count = ((span + width / 2) / width)
        .max((span + widest - 1) / widest)
        .min(span / beads.minimum_line().0)
        .max(1);
    if span < beads.minimum_line().0 || span > count * widest {
        return Err(SolidError::Width {
            layer,
            point: region.boundary[0],
        });
    }
    reserve_rows(count, budget)?;
    let positions = (0..count).map(|i| {
        let edge = |j: i32| {
            i32::try_from(i64::from(j) * i64::from(span) / i64::from(count))
                .expect("edge within span")
        };
        let (a, b) = (edge(i), edge(i + 1));
        // Crossings own the lower edge, not the upper, for a one-cell pitch.
        Row::new(low + ((a + b + 1) / 2).min(b - 1), Microns(b - a))
    });
    Ok(positions.collect())
}

fn reserve_rows(count: i32, budget: &mut Budget) -> Result<(), SolidError> {
    if count > 65_536 {
        return Err(SolidError::Limit);
    }
    budget.charge(usize::try_from(count).expect("positive row count"))
}

fn cross(
    rows: &mut [Row],
    a: (i32, i32),
    b: (i32, i32),
    remaining: &mut usize,
    budget: &mut Budget,
) -> Result<(), SolidError> {
    let ((x0, y0), (x1, y1)) = if a.1 <= b.1 { (a, b) } else { (b, a) };
    // One incident edge owns a vertex that lies exactly on a scan line.
    let first = rows.partition_point(|row| row.at < y0);
    let end = rows.partition_point(|row| row.at < y1);
    *remaining = remaining
        .checked_sub(end - first)
        .ok_or(SolidError::Limit)?;
    budget.charge(end - first)?;
    let height = i64::from(y1 - y0);
    for row in &mut rows[first..end] {
        let n = i64::from(row.at - y0) * i64::from(x1 - x0);
        let dx = (n + height / 2).div_euclid(height);
        row.crossings
            .push(x0 + i32::try_from(dx).expect("intersection between bounded vertices"));
    }
    Ok(())
}
