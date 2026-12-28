//! Paths shared by geometry planning and later motion planning.

use crate::{Microns, Point};

/// Why a line is extruded, independently of its print speed or material.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    /// The exposed edge of the part or a hole.
    OuterWall,
    /// A subsequent pass inside an exposed wall.
    InnerWall,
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

impl Extrusion {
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
