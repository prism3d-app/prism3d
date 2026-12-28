//! Fill reachable columns with straight bed-anchored rows.

#[cfg(test)]
mod tests;

use std::ops::ControlFlow;

use super::bed::{BedSupportPlan, SupportFootprint, difference};
use super::{SupportBudget, SupportError, check, point_count};
use crate::extrusion::FULL_FLOW;
use crate::solids::budget::Budget;
use crate::solids::hatch::{Hatch, Pitch};
use crate::{
    Extrusion, ExtrusionMove, Limit, Microns, Path, Point, Progress, Region, Role, SolidError,
    polygon,
};

// At most one bounded mask's worth of rectangular bead strips per layer.
const MAX_LAYER_LINES: usize = 16_384;
const MAX_PITCH: i32 = 40_000;

/// Width and spacing of bed-anchored X-directed support lines.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SupportLineSettings {
    /// Nominal bead width between 0.1 and 4 mm.
    pub width: Microns,
    /// Centre spacing, at least one bead wide and at most 40 mm.
    pub pitch: Microns,
}

/// Scheduled regular-support paths on one existing layer.
#[derive(Debug, Eq, PartialEq)]
pub struct SupportPathLayer {
    /// Lower boundary.
    pub bottom: Microns,
    /// Upper boundary (print Z).
    pub top: Microns,
    /// X-directed strokes in Y order, then X order, without travel moves.
    pub lines: Vec<Extrusion>,
}

impl SupportPathLayer {
    /// Resolve nominal full-flow moves at the actual layer height.
    pub fn moves(&self) -> impl Iterator<Item = ExtrusionMove> + '_ {
        let height = i64::from(self.top.0) - i64::from(self.bottom.0);
        self.lines
            .iter()
            .flat_map(move |line| line.moves(height, FULL_FLOW))
    }
}

/// Reachable demand not covered by the nominal strips at its support ceiling.
#[derive(Debug, Eq, PartialEq)]
pub struct SupportBeadContact {
    /// One-based model layer, not the support layer.
    pub layer: usize,
    /// Reached area not covered by a grid-conservative interior bead strip. Includes
    /// deliberate gaps from sparse pitch; it does not include unreachable columns.
    pub unbacked: Vec<Region>,
}

/// Actual scheduled strokes and their geometric contact shortfall.
#[derive(Debug, Eq, PartialEq)]
pub struct SupportPathPlan {
    /// Paths on each layer of the reachability result, in the same order.
    pub layers: Vec<SupportPathLayer>,
    /// Reachable contacts with nonempty shortfall, ordered by model layer.
    pub contacts: Vec<SupportBeadContact>,
}

/// Hatch a bed-only section-mask plan without shifting rows between layers.
///
/// Bead centres inset from the footprint, preserving room for their widths
/// and end caps. Above the bed, keep only intervals with a scheduled stroke
/// directly below. The coverage estimate uses grid-conservative interior
/// strips between endpoints (no credit for end caps), not a deposition simulation.
///
/// This does not check clearance from actual model beads. The
/// [integration precondition](super::bed_supports#integration-precondition)
/// still applies to the returned paths, including around widened model walls.
///
/// # Errors
///
/// Returns [`SupportError`] for invalid bead settings, exceeded limits or
/// cancellation. No partial paths are returned.
pub async fn support_paths(
    plan: &BedSupportPlan,
    settings: SupportLineSettings,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<SupportPathPlan, SupportError> {
    if !(100..=4000).contains(&settings.width.0)
        || !(settings.width.0..=MAX_PITCH).contains(&settings.pitch.0)
    {
        return Err(SupportError::InvalidBeads);
    }
    let mut budget = SupportBudget::new();
    let mut hatch_budget = Budget::default();
    let total = plan.layers().len() + plan.contacts().len();
    let mut layers = Vec::with_capacity(plan.layers().len());
    let mut below = Vec::new();
    for (done, layer) in plan.layers().iter().enumerate() {
        let mut hatch = Hatch {
            done,
            total,
            budget: &mut hatch_budget,
            checkpoint: &mut checkpoint,
        };
        let candidates = candidates(layer, settings, &mut budget, &mut hatch).await?;
        let spans = if done == 0 {
            candidates
        } else {
            stacked(&candidates, &below)?
        };
        budget.retain_count(2 * spans.len())?;
        layers.push(SupportPathLayer {
            bottom: layer.bottom,
            top: layer.top,
            lines: spans.iter().map(|span| span.line(settings.width)).collect(),
        });
        below = spans;
    }
    let contacts =
        bead_contacts(plan, &layers, settings.width, &mut budget, &mut checkpoint).await?;
    check(Progress::Layers { done: total, total }, &mut checkpoint).await?;
    Ok(SupportPathPlan { layers, contacts })
}

async fn candidates(
    layer: &SupportFootprint,
    settings: SupportLineSettings,
    budget: &mut SupportBudget,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<Vec<Span>, SupportError> {
    // The offset can bevel near-straight edges. Allow for that chord
    // as well as grid rounding in offsetting and hatch intersections.
    let inset = (settings.width.0 + 1) / 2 + 5;
    let pitch = Pitch {
        width: settings.width,
        step: settings.pitch.0,
    };
    let mut spans = Vec::new();
    hatch.check().await.map_err(hatch_error)?;
    for region in layer.regions.iter() {
        hatch.check().await.map_err(hatch_error)?;
        let subject = std::slice::from_ref(region);
        budget.guard(subject.iter(), Microns(3 * inset + 32))?;
        let centre = polygon::offset(subject, Microns(-inset));
        budget.charge(point_count(centre.iter())?)?;
        for domain in &centre {
            hatch
                .aligned(domain, pitch, Role::Support, |line| {
                    collect(&mut spans, &line)
                })
                .await
                .map_err(hatch_error)?;
            if spans.len() > MAX_LAYER_LINES {
                return Err(Limit::Output.into());
            }
        }
    }
    budget.charge(spans.len())?;
    spans.sort_unstable();
    Ok(spans)
}

fn collect(spans: &mut Vec<Span>, line: &Extrusion) {
    // Store no more than the cap and one witness that it was exceeded.
    for (a, b, _) in line.segments() {
        if spans.len() > MAX_LAYER_LINES {
            break;
        }
        spans.push(Span {
            y: a.y,
            start: a.x,
            end: b.x,
        });
    }
}

fn hatch_error(error: SolidError) -> SupportError {
    if error == SolidError::Cancelled {
        SupportError::Cancelled
    } else {
        SupportError::Hatch(error)
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct Span {
    y: Microns,
    start: Microns,
    end: Microns,
}

impl Span {
    fn line(self, width: Microns) -> Extrusion {
        let ends = [self.start, self.end].map(|x| Point { x, y: self.y });
        Extrusion::uniform(Role::Support, Path::Open(ends.to_vec()), width)
    }
}

fn stacked(upper: &[Span], mut lower: &[Span]) -> Result<Vec<Span>, Limit> {
    let mut output = Vec::new();
    for span in upper {
        lower = &lower[lower.partition_point(|base| (base.y, base.end) <= (span.y, span.start))..];
        for base in lower
            .iter()
            .take_while(|base| base.y == span.y && base.start < span.end)
        {
            if output.len() == MAX_LAYER_LINES {
                return Err(Limit::Output);
            }
            output.push(Span {
                y: span.y,
                start: span.start.max(base.start),
                end: span.end.min(base.end),
            });
        }
    }
    Ok(output)
}

async fn bead_contacts(
    plan: &BedSupportPlan,
    layers: &[SupportPathLayer],
    width: Microns,
    budget: &mut SupportBudget,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<SupportBeadContact>, SupportError> {
    let mut output = Vec::new();
    let total = layers.len() + plan.contacts().len();
    for (index, contact) in plan.contacts().iter().enumerate() {
        check(
            Progress::Layers {
                done: layers.len() + index,
                total,
            },
            checkpoint,
        )
        .await?;
        let Some(ceiling) = contact.ceiling.filter(|_| !contact.reached.is_empty()) else {
            continue;
        };
        let lines = &layers[ceiling - 1].lines;
        let strips = bead_strips(lines, width, budget)?;
        let unbacked = difference(&contact.reached, &strips, budget)?;
        if !unbacked.is_empty() {
            budget.retain(&unbacked)?;
            output.push(SupportBeadContact {
                layer: contact.demand.layer,
                unbacked,
            });
        }
    }
    Ok(output)
}

fn bead_strips(
    lines: &[Extrusion],
    width: Microns,
    budget: &mut SupportBudget,
) -> Result<Vec<Region>, Limit> {
    budget.charge(4 * lines.len())?;
    let radius = width.0 / 2;
    Ok(lines
        .iter()
        .flat_map(Extrusion::segments)
        .map(|(a, b, _)| {
            let low = Microns(a.y.0 - radius);
            let high = Microns(a.y.0 + radius);
            Region {
                boundary: vec![
                    Point { x: a.x, y: low },
                    Point { x: b.x, y: low },
                    Point { x: b.x, y: high },
                    Point { x: a.x, y: high },
                ],
                holes: vec![],
            }
        })
        .collect())
}
