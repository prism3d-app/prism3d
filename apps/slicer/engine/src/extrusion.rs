//! Paths shared by geometry planning and later motion planning.

use crate::{Microns, Point, SolidLayer};

pub(crate) const FULL_FLOW: u16 = 10_000;

/// Why a line is extruded, independently of its print speed or material.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    /// The exposed edge of the part or a hole.
    OuterWall,
    /// A subsequent pass inside an exposed wall.
    InnerWall,
    /// Solid material exposed on the upper face.
    Top,
    /// Solid material exposed on the lower face.
    Bottom,
    /// Solid backing behind an exposed face.
    InternalSolid,
    /// Partial-density structure inside the solid shells.
    SparseInfill,
    /// A reduced-flow finishing pass over an exposed upper face.
    Ironing,
    /// A priming circuit outside the first-layer model footprint.
    Skirt,
    /// A regular support bead originating from the bed.
    Support,
}

/// Ordered extrusion centres. Closed loops do not repeat their first point.
#[derive(Debug, Eq, PartialEq)]
pub enum Path {
    /// A complete circuit.
    Closed(Vec<Point>),
    /// A stroke from its first point to its last.
    Open(Vec<Point>),
}

impl Path {
    /// Return the centres in extrusion order.
    pub fn points(&self) -> &[Point] {
        match self {
            Self::Closed(points) | Self::Open(points) => points,
        }
    }
}

/// A continuous line of material, including any changes of flow along it.
#[derive(Debug, Eq, PartialEq)]
pub struct Extrusion {
    /// Purpose of this path.
    pub role: Role,
    /// One bead width per segment, including the closing segment of a loop.
    pub widths: Vec<Microns>,
    /// Centre line, without travel moves.
    pub path: Path,
}

/// Material per unit of path length, in cubic micrometres per micrometre.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Flow(pub i64);

/// A single extrusion move with its volumetric flow at the planned layer height.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ExtrusionMove {
    /// Purpose of the continuous path containing this move.
    pub role: Role,
    /// Start of the segment.
    pub from: Point,
    /// End of the segment.
    pub to: Point,
    /// Width used to fill this segment.
    pub width: Microns,
    /// Volume per unit length, independent of printer speed.
    pub flow: Flow,
}

impl SolidLayer {
    /// Resolve per-move flow from actual layer height and local bead width.
    pub fn moves(&self) -> impl Iterator<Item = ExtrusionMove> + '_ {
        let height = i64::from(self.top.0) - i64::from(self.bottom.0);
        self.lines
            .iter()
            .flat_map(move |line| line.moves(height, FULL_FLOW))
    }
}

impl Extrusion {
    pub(crate) fn moves(
        &self,
        height: i64,
        flow_basis_points: u16,
    ) -> impl Iterator<Item = ExtrusionMove> + '_ {
        self.segments().map(move |(from, to, width)| {
            let nominal = height * i64::from(width.0);
            let flow = if flow_basis_points == FULL_FLOW {
                nominal
            } else {
                let full = i128::from(FULL_FLOW);
                let scaled =
                    (i128::from(nominal) * i128::from(flow_basis_points) + full / 2) / full;
                i64::try_from(scaled)
                    .expect("flow multiplier at most one")
                    .max(1)
            };
            ExtrusionMove {
                role: self.role,
                from,
                to,
                width,
                flow: Flow(flow),
            }
        })
    }

    pub(crate) fn uniform(role: Role, path: Path, width: Microns) -> Self {
        let count = path.points().len() - usize::from(matches!(path, Path::Open(_)));
        Self {
            role,
            widths: vec![width; count],
            path,
        }
    }

    /// Yield start, end and bead width in print order without adding travel.
    pub fn segments(&self) -> impl Iterator<Item = (Point, Point, Microns)> + '_ {
        let points = self.path.points();
        points
            .iter()
            .zip(points.iter().cycle().skip(1))
            .zip(&self.widths)
            .map(|((&a, &b), &width)| (a, b, width))
    }
}
