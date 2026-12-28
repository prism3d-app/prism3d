//! Project demand onto straight columns that can originate at the bed.

use std::ops::ControlFlow;
use std::sync::Arc;

use super::{OverhangSlope, SupportBudget, SupportDemand, SupportError, check, support_demand};
use crate::cut::EXTENT;
use crate::{Microns, Progress, Region, Section, polygon};

// Leave room for the worst-case mitre and rounding near the coordinate limit.
const MAX_XY_GAP: i32 = 40_000;

/// Resolved geometry settings for bed-only regular supports.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BedSupportSettings {
    /// Growth of the model that does not require support.
    pub slope: OverhangSlope,
    /// Minimum lateral gap from the supplied section masks on each support layer.
    /// This is not a clearance measurement against actual model bead footprints.
    pub section_xy_gap: Microns,
    /// Minimum distance from support top to the overhang's layer bottom.
    pub z_gap: Microns,
}

/// Reachability of one model layer's demand, independent of deposited beads.
#[derive(Debug, Eq, PartialEq)]
pub struct BedSupportContact {
    /// Original demanded geometry on the one-based model layer.
    pub demand: SupportDemand,
    /// Highest eligible support layer, one-based, or none if the Z gap cannot fit.
    pub ceiling: Option<usize>,
    /// Requested area with a clear straight route to the bed.
    pub reached: Arc<[Region]>,
    /// Requested area the selected bed-only mode cannot reach.
    pub unreachable: Arc<[Region]>,
}

/// Reachable support area at one Z, still without extrusion.
#[derive(Debug, Eq, PartialEq)]
pub struct SupportFootprint {
    /// Lower boundary of the support layer.
    pub bottom: Microns,
    /// Upper boundary of the support layer.
    pub top: Microns,
    /// Union of all reachable columns that extend through this layer.
    pub regions: Arc<[Region]>,
}

/// Bed-only contacts and layer masks measured against model sections, not toolpaths.
#[derive(Debug, Eq, PartialEq)]
pub struct BedSupportPlan {
    contacts: Vec<BedSupportContact>,
    layers: Vec<SupportFootprint>,
}

impl BedSupportPlan {
    /// Return one contact per model layer with nonempty support demand.
    pub fn contacts(&self) -> &[BedSupportContact] {
        &self.contacts
    }

    /// Return masks from the bed up, including layers with no supports.
    pub fn layers(&self) -> &[SupportFootprint] {
        &self.layers
    }
}

/// Plan straight columns from the bed that avoid the supplied section masks.
///
/// The geometry occupies only existing layers. A ceiling is the highest layer
/// that leaves the requested Z gap, not a claim that a bead can fit there.
/// Unreachable area is reported on the original overhang, not routed elsewhere.
///
/// # Integration precondition
///
/// Supply the original model sections. This step does not see extrusions:
/// even a reached column may collide with a model bead that extends beyond
/// its section, such as a widened thin wall. Before using these masks for a
/// print, verify the resulting support beads against the actual model bead
/// footprints and enforce the requested clearance there. If that check
/// cannot be made, do not expose this plan as printable. Inflating the input
/// sections is not a substitute: that also changes overhang detection.
///
/// # Errors
///
/// Returns [`SupportError`] for invalid settings or sections, exceeded limits,
/// or cancellation. No partial masks or contacts are returned on failure.
pub async fn bed_supports(
    sections: &[Section],
    settings: BedSupportSettings,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<BedSupportPlan, SupportError> {
    if !(0..=MAX_XY_GAP).contains(&settings.section_xy_gap.0)
        || !(0..=EXTENT).contains(&settings.z_gap.0)
    {
        return Err(SupportError::InvalidClearance);
    }
    // Give the caller monotonic progress across detection, reachability
    // and the descending union pass.
    let size = sections.len();
    let demands = support_demand(sections, settings.slope, async |progress| {
        let progress = match progress {
            Progress::Layers { done, .. } => Progress::Layers {
                done,
                total: 3 * size,
            },
            Progress::Faces { done, total } => Progress::Faces { done, total },
        };
        checkpoint(progress).await
    })
    .await?;
    let mut budget = SupportBudget::new();
    let contacts = contacts(sections, settings, demands, &mut budget, &mut checkpoint).await?;
    let layers = support_layers(sections, &contacts, &mut budget, &mut checkpoint).await?;
    Ok(BedSupportPlan { contacts, layers })
}

async fn contacts(
    sections: &[Section],
    settings: BedSupportSettings,
    demands: Vec<SupportDemand>,
    budget: &mut SupportBudget,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<BedSupportContact>, SupportError> {
    let mut prefix = KeepOut::default();
    let mut contacts = Vec::with_capacity(demands.len());
    for demand in demands {
        let previous = &sections[..demand.layer - 1];
        let cutoff = sections[demand.layer - 1].bottom.0 - settings.z_gap.0;
        let ceiling = previous.partition_point(|layer| layer.top.0 <= cutoff);
        let progress = Progress::Layers {
            done: sections.len() + demand.layer - 1,
            total: 3 * sections.len(),
        };
        check(progress, checkpoint).await?;
        let reached = if ceiling == 0 {
            vec![]
        } else {
            prefix
                .advance(
                    &previous[..ceiling],
                    settings.section_xy_gap,
                    budget,
                    progress,
                    checkpoint,
                )
                .await?;
            clear_column(
                &demand.regions,
                &prefix.regions,
                &previous[ceiling..],
                budget,
                progress,
                checkpoint,
            )
            .await?
        };
        let unreachable = difference(&demand.regions, &reached, budget)?;
        budget.retain(&reached)?;
        budget.retain(&unreachable)?;
        contacts.push(BedSupportContact {
            demand,
            ceiling: (ceiling != 0).then_some(ceiling),
            reached: reached.into(),
            unreachable: unreachable.into(),
        });
    }
    Ok(contacts)
}

#[derive(Default)]
struct KeepOut {
    layers: usize,
    regions: Vec<Region>,
}

impl KeepOut {
    async fn advance(
        &mut self,
        lower: &[Section],
        gap: Microns,
        budget: &mut SupportBudget,
        progress: Progress,
        checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
    ) -> Result<(), SupportError> {
        // Demand layer and eligibility cutoff are both monotonic, so only
        // add newly occupied layers; do not retain a union for every prefix.
        while self.layers < lower.len() {
            check(progress, checkpoint).await?;
            let section = &lower[self.layers];
            let previous = self.layers.checked_sub(1).map(|i| &lower[i].regions);
            self.layers += 1;
            budget.charge(super::point_count(section.regions.iter())?)?;
            if section.regions.is_empty() || previous == Some(&section.regions) {
                continue;
            }
            let padded;
            let mask = if gap.0 == 0 {
                section.regions.as_slice()
            } else {
                // Cover rounding and the shallow bevel at near-straight joins.
                let distance = gap.0 + (gap.0 + 1023) / 1024 + 3;
                budget.guard(section.regions.iter(), Microns(3 * distance + 32))?;
                padded = polygon::offset(&section.regions, Microns(distance));
                check(progress, checkpoint).await?;
                &padded
            };
            self.regions = union(&self.regions, mask, budget)?;
        }
        Ok(())
    }
}

async fn clear_column(
    demand: &[Region],
    occupied: &[Region],
    z_gap: &[Section],
    budget: &mut SupportBudget,
    progress: Progress,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<Region>, SupportError> {
    let mut open = difference(demand, occupied, budget)?;
    for section in z_gap {
        if open.is_empty() {
            break;
        }
        check(progress, checkpoint).await?;
        budget.charge(1)?;
        if !section.regions.is_empty() {
            open = difference(&open, &section.regions, budget)?;
        }
    }
    Ok(open)
}

async fn support_layers(
    sections: &[Section],
    contacts: &[BedSupportContact],
    budget: &mut SupportBudget,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<SupportFootprint>, SupportError> {
    let mut events = contacts
        .iter()
        .rev()
        .filter(|contact| !contact.reached.is_empty())
        .peekable();
    let mut active: Arc<[Region]> = Arc::from([]);
    let mut layers = Vec::with_capacity(sections.len());
    for (done, (index, layer)) in sections.iter().enumerate().rev().enumerate() {
        let progress = Progress::Layers {
            done: 2 * sections.len() + done,
            total: 3 * sections.len(),
        };
        check(progress, checkpoint).await?;
        while events
            .peek()
            .is_some_and(|contact| contact.ceiling == Some(index + 1))
        {
            let Some(contact) = events.next() else { break };
            check(progress, checkpoint).await?;
            if active.is_empty() {
                active = Arc::clone(&contact.reached);
            } else {
                let merged = union(&active, &contact.reached, budget)?;
                budget.retain(&merged)?;
                active = merged.into();
            }
        }
        layers.push(SupportFootprint {
            bottom: layer.bottom,
            top: layer.top,
            regions: Arc::clone(&active),
        });
    }
    check(
        Progress::Layers {
            done: 3 * sections.len(),
            total: 3 * sections.len(),
        },
        checkpoint,
    )
    .await?;
    layers.reverse();
    Ok(layers)
}

pub(super) fn difference(
    a: &[Region],
    b: &[Region],
    budget: &mut SupportBudget,
) -> Result<Vec<Region>, SupportError> {
    budget.charge(super::point_count(a.iter())?)?;
    if a.is_empty() || b.is_empty() {
        return Ok(a.to_vec());
    }
    budget.guard(a.iter().chain(b), Microns(0))?;
    let output = polygon::difference(a, b);
    budget.charge(super::point_count(output.iter())?)?;
    Ok(output)
}

fn union(
    a: &[Region],
    b: &[Region],
    budget: &mut SupportBudget,
) -> Result<Vec<Region>, SupportError> {
    budget.guard(a.iter().chain(b), Microns(0))?;
    let output = polygon::union(a, b);
    budget.charge(super::point_count(output.iter())?)?;
    Ok(output)
}
