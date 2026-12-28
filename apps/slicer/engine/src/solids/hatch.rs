//! Clip parallel extrusion lines to an island, including all its voids.

use super::{Budget, MAX_LINES, SolidError, SolidLayer, allocate, check};
use crate::{
    Extrusion, Microns, Path, Point, Progress, Region, Role, WallSettings, polygon, walls,
};
use std::ops::ControlFlow;

#[derive(Clone, Copy)]
enum Axis {
    X,
    Y,
}

impl Axis {
    fn for_layer(index: usize) -> Self {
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
}

pub(super) async fn fill(
    plan: &mut SolidLayer,
    beads: WallSettings,
    done: usize,
    total: usize,
    budget: &mut Budget,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<(), SolidError> {
    let progress = Progress::Layers { done, total };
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
    for (role, region) in parts
        .into_iter()
        .flat_map(|(role, regions)| regions.iter().map(move |r| (role, r)))
    {
        check(progress, checkpoint).await?;
        let direction = rectangle_axis(region, beads, axis);
        if direction.is_none() && fill_strip(plan, region, role, beads, done + 1, budget)? {
            continue;
        }
        let axis = direction.unwrap_or(axis);
        let rows = scan(region, axis, beads, done + 1, budget)?;
        for (i, row) in rows.iter().enumerate() {
            if i.is_multiple_of(128) {
                check(progress, checkpoint).await?;
            }
            row.emit(axis, role, &mut plan.lines, budget)?;
        }
    }
    Ok(())
}

fn fill_strip(
    plan: &mut SolidLayer,
    region: &Region,
    role: Role,
    beads: WallSettings,
    layer: usize,
    budget: &mut Budget,
) -> Result<bool, SolidError> {
    let (strip, work) = walls::strip(region, role, beads, layer)?;
    budget.charge(work)?;
    budget.add_lines(strip.len())?;
    for stroke in &strip {
        budget.retain_points(stroke.path.points().len())?;
    }
    let filled = !strip.is_empty();
    plan.lines.extend(strip);
    Ok(filled)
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

fn scan(
    region: &Region,
    axis: Axis,
    beads: WallSettings,
    layer: usize,
    budget: &mut Budget,
) -> Result<Vec<Row>, SolidError> {
    let mut rows = rows(region, axis, beads, layer)?;
    budget.charge(rows.len())?;
    // A crossing is one end of a potential extrusion. Bound temporary
    // storage separately from the much larger whole-stack work budget.
    const MAX_CROSSINGS: usize = 262_144;
    let mut remaining = MAX_CROSSINGS;
    for ring in region.rings() {
        let mut a = ring[ring.len() - 1];
        for &b in ring {
            cross(&mut rows, axis.along(a), axis.along(b), &mut remaining)?;
            a = b;
        }
    }
    budget.charge(MAX_CROSSINGS - remaining)?;
    for row in &mut rows {
        row.crossings.sort_unstable();
    }
    Ok(rows)
}

impl Budget {
    fn add_lines(&mut self, n: usize) -> Result<(), SolidError> {
        self.lines += n;
        if self.lines > MAX_LINES {
            return Err(SolidError::Limit);
        }
        Ok(())
    }
}

struct Row {
    at: i32,
    width: Microns,
    crossings: Vec<i32>,
}

impl Row {
    fn emit(
        &self,
        axis: Axis,
        role: Role,
        lines: &mut Vec<Extrusion>,
        budget: &mut Budget,
    ) -> Result<(), SolidError> {
        for pair in self.crossings.as_chunks::<2>().0 {
            if pair[0] == pair[1] {
                continue;
            }
            budget.add_lines(1)?;
            budget.retain_points(2)?;
            let pts = pair.iter().map(|&x| axis.point(x, self.at)).collect();
            lines.push(Extrusion::uniform(role, Path::Open(pts), self.width));
        }
        Ok(())
    }
}

// Divide the entire span into adjacent bands. Use cumulative rounding so
// that the last partial pitch is shared, not filled with an overlapping row.
fn rows(
    region: &Region,
    axis: Axis,
    beads: WallSettings,
    layer: usize,
) -> Result<Vec<Row>, SolidError> {
    let values = region.boundary.iter().map(|&p| axis.along(p).1);
    let low = values.clone().min().expect("validated boundary");
    let high = values.max().expect("validated boundary");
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
    // Bound row storage before allocating, even for micrometre settings.
    if count > 65_536 {
        return Err(SolidError::Limit);
    }
    let positions = (0..count).map(|i| {
        let edge = |j: i32| {
            i32::try_from(i64::from(j) * i64::from(span) / i64::from(count))
                .expect("edge within span")
        };
        let (a, b) = (edge(i), edge(i + 1));
        Row {
            // Crossings own the lower edge, not the upper, for a one-cell pitch.
            at: low + ((a + b + 1) / 2).min(b - 1),
            width: Microns(b - a),
            crossings: Vec::new(),
        }
    });
    Ok(positions.collect())
}

fn cross(
    rows: &mut [Row],
    a: (i32, i32),
    b: (i32, i32),
    remaining: &mut usize,
) -> Result<(), SolidError> {
    let ((x0, y0), (x1, y1)) = if a.1 <= b.1 { (a, b) } else { (b, a) };
    // One incident edge owns a vertex that lies exactly on a scan line.
    let first = rows.partition_point(|row| row.at < y0);
    let end = rows.partition_point(|row| row.at < y1);
    *remaining = remaining
        .checked_sub(end - first)
        .ok_or(SolidError::Limit)?;
    let height = i64::from(y1 - y0);
    for row in &mut rows[first..end] {
        let n = i64::from(row.at - y0) * i64::from(x1 - x0);
        let dx = (n + height / 2).div_euclid(height);
        row.crossings
            .push(x0 + i32::try_from(dx).expect("intersection between bounded vertices"));
    }
    Ok(())
}
