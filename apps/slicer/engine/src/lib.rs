//! Deterministic, printer-independent geometry for Prism3D Slicer.

mod cut;
mod extrusion;
mod infill;
mod join;
mod polygon;
mod skirt;
mod solids;
mod support;
mod walls;

pub use extrusion::{Extrusion, ExtrusionMove, Flow, Path, Role};
pub use infill::{InfillError, InfillLayer, InfillPath, InfillPattern, InfillSettings, infill};
pub use skirt::{SkirtError, SkirtLayer, SkirtSettings, skirt};
pub use solids::{ShellDepth, SolidError, SolidLayer, SolidSettings, solids};
pub use support::{
    BedSupportContact, BedSupportPlan, BedSupportSettings, OverhangSlope, SupportBeadContact,
    SupportDemand, SupportError, SupportFootprint, SupportLineSettings, SupportPathLayer,
    SupportPathPlan, bed_supports, support_demand, support_paths,
};
pub use walls::{
    Detail, DetailChange, Level, WallError, WallLayer, WallPlan, WallSettings, WallSettingsError,
    walls,
};

use std::ops::ControlFlow;

use thiserror::Error;

/// Signed distance on the engine's 0.001 mm grid.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Microns(pub i32);

/// Position on the plate in the part's placed coordinate system.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Point {
    /// Horizontal position.
    pub x: Microns,
    /// Depth on the plate.
    pub y: Microns,
}

/// A placed mesh vertex, with the bed at Z = 0.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Vertex {
    /// Position projected onto the plate.
    pub xy: Point,
    /// Height above the bed.
    pub z: Microns,
}

/// One face, counterclockwise as seen from outside the solid.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Triangle(pub [Vertex; 3]);

/// Layer thicknesses measured from the bed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LayerHeights {
    /// Thickness of the layer touching the bed.
    pub first: Microns,
    /// Thickness of every following layer.
    pub subsequent: Microns,
}

/// One island of material. Rings start at their least (x, y) and close implicitly.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Region {
    /// Counterclockwise outside edge.
    pub boundary: Vec<Point>,
    /// Clockwise voids cut out of this island.
    pub holes: Vec<Vec<Point>>,
}

/// A local correction made only in the slice, never in the source mesh.
#[derive(Debug, Eq, PartialEq)]
pub enum SectionWarning {
    /// A gap between two open endpoints was bridged.
    JoinedGap {
        /// End of the interrupted boundary.
        from: Point,
        /// Start of the next edge.
        to: Point,
    },
    /// A closed ring had inconsistent face directions at this point.
    InconsistentWinding(Point),
}

/// The material at the midpoint of a layer, before placing extrusion paths.
#[derive(Debug, Eq, PartialEq)]
pub struct Section {
    /// Lower layer boundary.
    pub bottom: Microns,
    /// Upper layer boundary (print Z).
    pub top: Microns,
    /// Disjoint solid islands, ordered by boundary.
    pub regions: Vec<Region>,
    /// Located warnings for this layer.
    pub warnings: Vec<SectionWarning>,
}

/// Work completed at a point where the worker can yield or cancel.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Progress {
    /// Mesh faces checked and assigned to sampling planes.
    Faces {
        /// Number of faces already processed.
        done: usize,
        /// Input face count.
        total: usize,
    },
    /// Layer contours assembled.
    Layers {
        /// Number of completed layers.
        done: usize,
        /// Number of layers to process.
        total: usize,
    },
}

/// A resource that would exceed the engine's bounded workspace.
#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum Limit {
    /// Input faces.
    #[error("too many triangles")]
    Faces,
    /// Sampling planes.
    #[error("too many layers")]
    Layers,
    /// Face-plane intersections in the whole model.
    #[error("too many cuts")]
    Cuts,
    /// Complexity of a single section.
    #[error("section too complex")]
    Section,
    /// Points retained across all output layers.
    #[error("too many output vertices")]
    Output,
}

/// A failure to obtain closed, bounded sections. Never includes partial output.
#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum SectionError {
    /// Both layer heights must be positive and within the coordinate range.
    #[error("invalid layer heights")]
    InvalidHeights,
    /// Vertex outside the supported volume.
    #[error("vertex out of range at {0:?}")]
    OutsideVolume(Vertex),
    /// No sampling plane contained any material.
    #[error("no material to slice")]
    Empty,
    /// A broken section cannot be closed within tolerance.
    #[error("open boundary at {point:?} in layer {layer}")]
    Open {
        /// One-based layer number.
        layer: usize,
        /// Unmatched endpoint.
        point: Point,
    },
    /// A mesh, processing or output budget was exceeded.
    #[error(transparent)]
    Limit(#[from] Limit),
    /// The caller stopped the job.
    #[error("cancelled")]
    Cancelled,
}

/// Compute the closed sections of a placed triangle mesh, from the bed upwards.
///
/// The caller can yield to its event loop at each checkpoint. Return
/// `ControlFlow::Break(())` to stop, or drop the future to discard all work.
///
/// # Errors
///
/// Returns a [`SectionError`] for invalid input, unclosable contours, resource
/// limits, an empty result or cancellation.
pub async fn sections(
    mesh: &[Triangle],
    heights: LayerHeights,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<Section>, SectionError> {
    let schedule = cut::planes(mesh, heights, &mut checkpoint).await?;
    let total = schedule.len();
    let mut active = Vec::new();
    let mut layers = Vec::with_capacity(total);
    let mut output = join::Output::default();
    let mut bottom = Microns(0);
    for (done, starts) in schedule.into_iter().enumerate() {
        if checkpoint(Progress::Layers { done, total })
            .await
            .is_break()
        {
            return Err(SectionError::Cancelled);
        }
        let top = heights.top(done);
        let segments = cut::plane(mesh, heights, done, &mut active, starts)?;
        let section = join::section(segments, done + 1, bottom, top, &mut output)?;
        layers.push(section);
        bottom = top;
    }
    if output.is_empty() {
        return Err(SectionError::Empty);
    }
    Ok(layers)
}
