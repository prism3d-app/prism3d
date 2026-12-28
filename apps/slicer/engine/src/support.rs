//! Determine which part regions need support before deciding what can reach them.

mod bed;
mod paths;

use std::ops::ControlFlow;

use thiserror::Error;

use crate::cut::{EXTENT, MAX_LAYERS};
use crate::{Limit, Microns, Progress, Region, Section, SolidError, polygon};

pub use bed::{
    BedSupportContact, BedSupportPlan, BedSupportSettings, SupportFootprint, bed_supports,
};
pub use paths::{
    SupportBeadContact, SupportLineSettings, SupportPathLayer, SupportPathPlan, support_paths,
};

// Bound one sweep or boolean, then bound repeated work and retained masks separately.
const MAX_POINTS_PER_MASK: usize = 65_536;
const MAX_WORK: usize = 32_000_000;
const MAX_RETAINED_POINTS: usize = 1_000_000;

/// Allowed horizontal growth in micrometres per 100 µm of rise.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OverhangSlope(u16);

impl OverhangSlope {
    /// Set the growth allowance from 0 to 200 µm horizontally per 100 µm vertically.
    ///
    /// # Errors
    ///
    /// Returns [`SupportError::InvalidSlope`] for a value above 200.
    pub fn try_new(hundredths: u16) -> Result<Self, SupportError> {
        if hundredths > 200 {
            return Err(SupportError::InvalidSlope);
        }
        Ok(Self(hundredths))
    }

    fn reach(self, below: &Section, current: &Section) -> Microns {
        // Contiguous bounds: top minus the previous bottom is twice the
        // distance between sampling midpoints. Round only the final reach.
        let twice_rise = current.top.0 - below.bottom.0;
        Microns(twice_rise * i32::from(self.0) / 200)
    }
}

/// Model area that needs support under this layer, before bed reachability is checked.
#[derive(Debug, Eq, PartialEq)]
pub struct SupportDemand {
    /// One-based layer number in the input stack.
    pub layer: usize,
    /// Regions in which the model extends past the lower layer's supportable area.
    pub regions: Vec<Region>,
}

/// Failure to analyse support for the entire stack.
#[derive(Debug, Error, Eq, PartialEq)]
pub enum SupportError {
    /// The slope is above the accepted range.
    #[error("invalid overhang slope")]
    InvalidSlope,
    /// A requested XY or Z gap is outside the allowed range.
    #[error("invalid bed-support clearance")]
    InvalidClearance,
    /// Width or row pitch is outside the allowed range.
    #[error("invalid support bead settings")]
    InvalidBeads,
    /// There are no input layers.
    #[error("missing layer stack")]
    NoLayers,
    /// Layers do not start at the bed or a layer has invalid height or is not contiguous.
    #[error("invalid support input bounds on layer {0}")]
    InvalidLayer(usize),
    /// The input's winding, area or coordinates are invalid.
    #[error("invalid support input polygon on layer {0}")]
    InvalidRegion(usize),
    /// Geometry, processing or retained output exceeded a limit.
    #[error(transparent)]
    Limit(#[from] Limit),
    /// A bounded hatch operation could not produce paths.
    #[error("support hatch failed: {0}")]
    Hatch(#[source] SolidError),
    /// The caller stopped the step.
    #[error("cancelled")]
    Cancelled,
}

/// Find where the part extends beyond the layer below and the allowed horizontal reach.
///
/// The bed layer itself never requests support. An empty layer above the bed
/// can leave all model material on the next layer unsupported. Return only
/// nonempty demands, in layer order. This stage does not make a bridge or bed
/// reachability decision, generate paths, or guarantee a printable model.
///
/// # Errors
///
/// Returns [`SupportError`] on invalid layers or geometry, exceeded limits or
/// cancellation. A failure does not return partial demand.
pub async fn support_demand(
    sections: &[Section],
    slope: OverhangSlope,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<SupportDemand>, SupportError> {
    let total = sections.len();
    if total == 0 {
        return Err(SupportError::NoLayers);
    }
    if total > MAX_LAYERS {
        return Err(Limit::Layers.into());
    }
    let mut budget = SupportBudget::new();
    let mut previous = None;
    let mut demands = Vec::new();
    for (done, current) in sections.iter().enumerate() {
        let progress = Progress::Layers { done, total };
        check(progress, &mut checkpoint).await?;
        validate_layer_bounds(current, previous, done + 1)?;
        budget.charge(point_count(current.regions.iter())?)?;
        validate_regions(&current.regions, done + 1)?;
        if let Some(below) = previous
            && current.regions != below.regions
            && !current.regions.is_empty()
        {
            let allowance = slope.reach(below, current);
            let regions = unsupported(
                current,
                below,
                allowance,
                &mut budget,
                progress,
                &mut checkpoint,
            )
            .await?;
            if !regions.is_empty() {
                budget.retain(&regions)?;
                demands.push(SupportDemand {
                    layer: done + 1,
                    regions,
                });
            }
        }
        previous = Some(current);
    }
    check(Progress::Layers { done: total, total }, &mut checkpoint).await?;
    Ok(demands)
}

async fn unsupported(
    current: &Section,
    below: &Section,
    allowance: Microns,
    budget: &mut SupportBudget,
    progress: Progress,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<Region>, SupportError> {
    let lower = below.regions.as_slice();
    if lower.is_empty() {
        return Ok(current.regions.clone());
    }
    let expanded;
    let supportable = if allowance.0 == 0 {
        lower
    } else {
        // Bevels connect the translated endpoints without extending the
        // edge rays into long convex mitres. Only grid rounding adds reach.
        budget.guard(lower.iter(), Microns(allowance.0 + 2))?;
        expanded = polygon::bevel_offset(lower, allowance);
        check(progress, checkpoint).await?;
        &expanded
    };
    budget.guard(current.regions.iter().chain(supportable), Microns(0))?;
    Ok(polygon::difference(&current.regions, supportable))
}

fn validate_layer_bounds(
    current: &Section,
    previous: Option<&Section>,
    layer: usize,
) -> Result<(), SupportError> {
    let bottom = previous.map_or(Microns(0), |s| s.top);
    if current.bottom != bottom || current.top <= bottom || current.top.0 > EXTENT {
        return Err(SupportError::InvalidLayer(layer));
    }
    Ok(())
}

fn validate_regions(regions: &[Region], layer: usize) -> Result<(), SupportError> {
    for (index, ring) in regions.iter().flat_map(|region| region.rings().enumerate()) {
        let area = polygon::twice_area(ring);
        if area == 0 || (area > 0) != (index == 0) || !ring.iter().all(in_range) {
            return Err(SupportError::InvalidRegion(layer));
        }
    }
    Ok(())
}

fn in_range(point: &crate::Point) -> bool {
    (-EXTENT..=EXTENT).contains(&point.x.0) && (-EXTENT..=EXTENT).contains(&point.y.0)
}

async fn check(
    progress: Progress,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<(), SupportError> {
    if checkpoint(progress).await.is_break() {
        return Err(SupportError::Cancelled);
    }
    Ok(())
}

struct SupportBudget {
    work: usize,
    output: usize,
}

impl SupportBudget {
    fn new() -> Self {
        Self {
            work: MAX_WORK,
            output: MAX_RETAINED_POINTS,
        }
    }

    fn guard<'a>(
        &mut self,
        input: impl Iterator<Item = &'a Region> + Clone,
        pad: Microns,
    ) -> Result<(), Limit> {
        self.charge(point_count(input.clone())?)?;
        self.charge(polygon::count_edge_pairs(input, pad)?)
    }

    fn charge(&mut self, work: usize) -> Result<(), Limit> {
        self.work = self.work.checked_sub(work).ok_or(Limit::Section)?;
        Ok(())
    }

    fn retain(&mut self, regions: &[Region]) -> Result<(), Limit> {
        self.retain_count(point_count(regions.iter())?)
    }

    fn retain_count(&mut self, count: usize) -> Result<(), Limit> {
        self.output = self.output.checked_sub(count).ok_or(Limit::Output)?;
        Ok(())
    }
}

fn point_count<'a>(input: impl Iterator<Item = &'a Region>) -> Result<usize, Limit> {
    input
        .flat_map(Region::rings)
        .try_fold(0usize, |count, ring| {
            // Even a malformed empty ring costs an iteration to inspect.
            let points = ring.len().max(1);
            let left = MAX_POINTS_PER_MASK - count;
            if points > left {
                return Err(Limit::Section);
            }
            Ok(count + points)
        })
}
