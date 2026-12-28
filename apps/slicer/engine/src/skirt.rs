//! Plan a priming skirt outside the first-layer keep-out, not model interiors.

use std::ops::ControlFlow;

use thiserror::Error;

use crate::cut::{EXTENT, Segment};
use crate::extrusion::FULL_FLOW;
use crate::{
    Extrusion, ExtrusionMove, Limit, Microns, Path, Point, Progress, Region, Role, polygon,
};

// Limit a single non-yielding hull/offset and the number of passes over it.
const MAX_FOOTPRINT_POINTS: usize = 65_536;
const MAX_HULL_POINTS: usize = 4_096;
const MAX_LOOPS: u8 = 32;
const MAX_REACH: i32 = 40_000;
const MAX_OUTPUT_POINTS: usize = 262_144;

/// Resolved distances for a first-layer skirt, in micrometres.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SkirtSettings {
    /// Uniform bead width, from 0.1 to 4 mm.
    pub width: Microns,
    /// Minimum requested clearance from the model to the nearest bead edge.
    pub gap: Microns,
    /// Number of circuits (1–32). To disable a skirt, omit this step.
    pub loops: u8,
}

/// Priming paths to place before the model at the first layer's print Z.
#[derive(Debug, Eq, PartialEq)]
pub struct SkirtLayer {
    top: Microns,
    /// Closed paths ordered from innermost to outermost.
    pub lines: Vec<Extrusion>,
}

impl SkirtLayer {
    /// Return the first layer's upper boundary, measured from the bed.
    pub fn top(&self) -> Microns {
        self.top
    }

    /// Resolve flow from the actual first-layer height and bead width.
    pub fn moves(&self) -> impl Iterator<Item = ExtrusionMove> + '_ {
        self.lines
            .iter()
            .flat_map(|line| line.moves(i64::from(self.top.0), FULL_FLOW))
    }
}

/// Failure to produce a complete skirt.
#[derive(Debug, Error, Eq, PartialEq)]
pub enum SkirtError {
    /// The gap, width, loop count or their combined reach is out of range.
    #[error("invalid skirt settings")]
    InvalidSettings,
    /// The first-layer height is not positive and within the coordinate range.
    #[error("invalid first-layer height")]
    InvalidHeight,
    /// A footprint exterior is degenerate, has the wrong winding, or lies out of range.
    #[error("invalid first-layer footprint")]
    InvalidFootprint,
    /// The polygon offset did not produce one unbroken exterior circuit.
    #[error("could not form a closed skirt")]
    Offset,
    /// Geometry, intersection work or retained output exceeded the stage's limit.
    #[error(transparent)]
    Limit(#[from] Limit),
    /// The caller stopped the step.
    #[error("cancelled")]
    Cancelled,
}

/// Put one circuit per pass around the convex envelope of all bed-layer footprints.
///
/// Supply the first-layer XY keep-out, including intentionally widened parts of
/// model paths. For ordinary walls this is the first [`crate::Section`]'s regions.
/// Holes and upper layers do not influence the result. An empty footprint emits no
/// skirt. The caller checks the result against its build area and chooses material.
///
/// # Errors
///
/// Returns [`SkirtError`] on invalid settings or exterior geometry, exceeded
/// limits, unusable offsets, or cancellation. No partial skirt escapes.
pub async fn skirt(
    footprint: &[Region],
    first_height: Microns,
    settings: SkirtSettings,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<SkirtLayer, SkirtError> {
    let first = settings.first_centre()?;
    if !(1..=EXTENT).contains(&first_height.0) {
        return Err(SkirtError::InvalidHeight);
    }
    check(0, &mut checkpoint).await?;
    let mut lines = Vec::new();
    if !footprint.is_empty() {
        let hull = Region {
            boundary: envelope(footprint)?,
            holes: vec![],
        };
        let mut remaining = MAX_OUTPUT_POINTS;
        for index in 0..settings.loops {
            check(0, &mut checkpoint).await?;
            let distance = first + i32::from(index) * settings.width.0;
            let ring = circuit(&hull, distance)?;
            remaining = remaining.checked_sub(ring.len()).ok_or(Limit::Output)?;
            lines.push(Extrusion::uniform(
                Role::Skirt,
                Path::Closed(ring),
                settings.width,
            ));
        }
    }
    check(1, &mut checkpoint).await?;
    Ok(SkirtLayer {
        top: first_height,
        lines,
    })
}

impl SkirtSettings {
    fn first_centre(self) -> Result<i32, SkirtError> {
        if !(100..=4_000).contains(&self.width.0)
            || !(1..=MAX_REACH).contains(&self.gap.0)
            || !(1..=MAX_LOOPS).contains(&self.loops)
        {
            return Err(SkirtError::InvalidSettings);
        }
        let reach = self.gap.0 + self.width.0 * i32::from(self.loops);
        if reach > MAX_REACH {
            return Err(SkirtError::InvalidSettings);
        }
        // The 5° near-straight bevel can lose < 1/1024 of the radius.
        // Apply the same allowance to all passes to keep the pitch at one width.
        let rounding = (reach + 1023) / 1024 + 3;
        Ok(self.gap.0 + (self.width.0 + 1) / 2 + rounding)
    }
}

async fn check(
    done: usize,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<(), SkirtError> {
    match checkpoint(Progress::Layers { done, total: 1 }).await {
        ControlFlow::Continue(()) => Ok(()),
        ControlFlow::Break(()) => Err(SkirtError::Cancelled),
    }
}

fn envelope(footprint: &[Region]) -> Result<Vec<Point>, SkirtError> {
    let mut points = Vec::new();
    for region in footprint {
        let ring = &region.boundary;
        if ring.len() > MAX_FOOTPRINT_POINTS - points.len() {
            return Err(Limit::Section.into());
        }
        if ring.len() < 3 || !ring.iter().all(in_range) || polygon::twice_area(ring) <= 0 {
            return Err(SkirtError::InvalidFootprint);
        }
        points.extend(ring);
    }
    points.sort_unstable();
    points.dedup();
    // Discard collinear points so mesh subdivision does not change the result.
    let mut hull = half_hull(points.iter().copied());
    let mut upper = half_hull(points.iter().rev().copied());
    hull.pop();
    upper.pop();
    hull.extend(upper);
    if hull.len() > MAX_HULL_POINTS {
        return Err(Limit::Section.into());
    }
    Ok(hull)
}

fn in_range(point: &Point) -> bool {
    (-EXTENT..=EXTENT).contains(&point.x.0) && (-EXTENT..=EXTENT).contains(&point.y.0)
}

fn half_hull(points: impl Iterator<Item = Point>) -> Vec<Point> {
    let mut half = Vec::new();
    for point in points {
        while let [.., a, b] = half.as_slice() {
            if turn(*a, *b, point) > 0 {
                break;
            }
            half.pop();
        }
        half.push(point);
    }
    half
}

fn turn(a: Point, b: Point, c: Point) -> i64 {
    let x = |p: Point| i64::from(p.x.0 - a.x.0);
    let y = |p: Point| i64::from(p.y.0 - a.y.0);
    x(b) * y(c) - y(b) * x(c)
}

fn circuit(hull: &Region, distance: i32) -> Result<Vec<Point>, SkirtError> {
    // An expanded box encloses the shifted edge and both 45°-limited joins.
    let pad = 3 * distance + 32;
    let edges = hull
        .boundary
        .iter()
        .zip(hull.boundary.iter().cycle().skip(1))
        .map(|(a, b)| Segment {
            from: Point {
                x: Microns(a.x.0.min(b.x.0) - pad),
                y: Microns(a.y.0.min(b.y.0) - pad),
            },
            to: Point {
                x: Microns(a.x.0.max(b.x.0) + pad),
                y: Microns(a.y.0.max(b.y.0) + pad),
            },
        })
        .collect::<Vec<_>>();
    crate::join::bound_crossings(&edges)?;
    let mut outlines = polygon::offset(std::slice::from_ref(hull), Microns(distance));
    match outlines.pop() {
        Some(outline) if outlines.is_empty() && outline.holes.is_empty() => Ok(outline.boundary),
        _ => Err(SkirtError::Offset),
    }
}
