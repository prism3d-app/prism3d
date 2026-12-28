//! Add infill and an optional finishing pass to the masks left by solid planning.

mod mask;
mod sparse;

use std::ops::ControlFlow;

use thiserror::Error;

use crate::cut::{EXTENT, MAX_LAYERS};
use crate::extrusion::FULL_FLOW;
use crate::solids::budget::Budget;
use crate::solids::check;
use crate::solids::hatch::{Axis, Hatch, Pitch};
use crate::{
    Extrusion, ExtrusionMove, Microns, Progress, Region, Role, SolidError, SolidLayer, WallSettings,
};

/// Geometry used between the solid shells, at densities strictly between 0 and 100%.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InfillPattern {
    /// One line family, alternating X and Y from the bed up.
    Rectilinear,
    /// X then Y on each layer, sharing the requested material equally.
    Grid,
    /// Successive inward contours, including contours around openings.
    Concentric,
}

/// Resolved settings for the final interior and surface passes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InfillSettings {
    /// Use the same bead settings as solid planning.
    pub beads: WallSettings,
    /// Requested sparse pattern; ignored for hollow and fully solid infill.
    pub pattern: InfillPattern,
    /// Whole percent of the remaining interior, 0–100.
    pub density: u8,
    /// Regions with less net area than this become solid at intermediate densities.
    /// In square micrometres; zero disables the threshold.
    pub minimum_sparse_area: u64,
    /// Add a finishing pass on enabled and exposed solid tops only.
    pub ironing: bool,
}

/// One added path with a flow multiplier relative to its bead width and layer height.
#[derive(Debug, Eq, PartialEq)]
pub struct InfillPath {
    /// Ordered centre line and width, using the shared extrusion contract.
    pub line: Extrusion,
    flow_basis_points: u16,
}

/// Additional paths for one solid layer, in print order. Does not duplicate shell paths.
#[derive(Debug, Eq, PartialEq)]
pub struct InfillLayer {
    /// Lower layer boundary.
    pub bottom: Microns,
    /// Upper boundary and print Z for both normal infill and ironing.
    pub top: Microns,
    /// Infill by island and pass, followed by ironing.
    pub paths: Vec<InfillPath>,
}

impl InfillLayer {
    /// Resolve material per unit length from the actual height, local width and pass flow.
    pub fn moves(&self) -> impl Iterator<Item = ExtrusionMove> + '_ {
        let height = i64::from(self.top.0) - i64::from(self.bottom.0);
        self.paths
            .iter()
            .flat_map(move |path| path.line.moves(height, path.flow_basis_points))
    }
}

/// Failure to plan a complete set of added paths.
#[derive(Debug, Error, Eq, PartialEq)]
pub enum InfillError {
    /// Density is above 100%.
    #[error("infill density must be between 0 and 100 percent")]
    InvalidDensity,
    /// Shared fill validation, geometry and resource errors.
    #[error(transparent)]
    Geometry(#[from] SolidError),
}

/// Plan fill from [`SolidLayer::interior`] and optionally iron [`SolidLayer::exposed_top`].
///
/// Print the returned paths after the corresponding layer's solid paths.
/// Yield or cancel at the checkpoints, as with [`crate::solids`].
///
/// # Errors
///
/// Returns [`InfillError`] on invalid settings, invalid layer bounds or masks,
/// exceeded limits or cancellation. No partial stack escapes.
pub async fn infill(
    layers: &[SolidLayer],
    settings: InfillSettings,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<InfillLayer>, InfillError> {
    if settings.density > 100 {
        return Err(InfillError::InvalidDensity);
    }
    let total = layers.len();
    if total == 0 {
        return Err(SolidError::Mismatch.into());
    }
    if total > MAX_LAYERS {
        return Err(SolidError::Limit.into());
    }
    let mut budget = Budget::default();
    let mut result = Vec::with_capacity(total);
    let mut bottom = Microns(0);
    for (done, layer) in layers.iter().enumerate() {
        let mut hatch = Hatch {
            done,
            total,
            budget: &mut budget,
            checkpoint: &mut checkpoint,
        };
        hatch.check().await?;
        if layer.bottom != bottom || layer.top <= bottom || layer.top.0 > EXTENT {
            return Err(SolidError::Mismatch.into());
        }
        let paths = plan_layer(layer, settings, done, &mut hatch).await?;
        result.push(InfillLayer {
            bottom,
            top: layer.top,
            paths,
        });
        bottom = layer.top;
    }
    check(Progress::Layers { done: total, total }, &mut checkpoint).await?;
    Ok(result)
}

async fn plan_layer(
    layer: &SolidLayer,
    settings: InfillSettings,
    index: usize,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<Vec<InfillPath>, SolidError> {
    let axis = Axis::for_layer(index);
    let mut paths = Vec::new();
    if settings.density > 0 {
        hatch.budget.validate(index + 1, &layer.interior)?;
        for region in &layer.interior {
            if settings.density == 100 || small(region, settings.minimum_sparse_area) {
                hatch
                    .dense(
                        region,
                        settings.beads,
                        axis,
                        Role::InternalSolid,
                        append(&mut paths, FULL_FLOW),
                    )
                    .await?;
            } else {
                sparse::fill(region, settings, axis, hatch, &mut paths).await?;
            }
        }
    }
    if settings.ironing {
        hatch.budget.validate(index + 1, &layer.exposed_top)?;
        for region in &layer.exposed_top {
            iron(
                region,
                Axis::for_layer(index ^ 1),
                settings.beads,
                hatch,
                &mut paths,
            )
            .await?;
        }
    }
    Ok(paths)
}

fn small(region: &Region, threshold: u64) -> bool {
    threshold > 0 && mask::twice_area(region) < 2 * i128::from(threshold)
}

fn append(paths: &mut Vec<InfillPath>, flow_basis_points: u16) -> impl FnMut(Extrusion) + '_ {
    move |line| {
        paths.push(InfillPath {
            line,
            flow_basis_points,
        })
    }
}

async fn iron(
    region: &Region,
    axis: Axis,
    beads: WallSettings,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    paths: &mut Vec<InfillPath>,
) -> Result<(), SolidError> {
    const STEP: i32 = 100;
    const FLOW: u16 = FULL_FLOW / 10;
    let width = beads.width().0.min(STEP);
    let domain = mask::inset(region, mask::clearance(width), hatch).await?;
    for island in &domain {
        let pitch = Pitch {
            width: Microns(width),
            step: STEP,
        };
        hatch
            .periodic(island, axis, pitch, Role::Ironing, append(paths, FLOW))
            .await?;
    }
    Ok(())
}
