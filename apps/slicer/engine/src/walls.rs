//! Plan closed wall loops and resolve narrow material before infill.

mod narrow;
mod packing;
mod settings;

use std::ops::ControlFlow;
use std::sync::Arc;

use thiserror::Error;

use crate::cut::{EXTENT, MAX_LAYERS};
use crate::{Extrusion, Microns, Path, Point, Progress, Region, Role, Section, polygon};
pub use settings::{WallSettings, WallSettingsError};

/// The outcome for material too narrow for the requested walls.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum DetailChange {
    /// One minimum-width stroke replaces a narrower feature.
    Widened,
    /// The feature is smaller than the configured minimum.
    BelowMinimum,
    /// A widened stroke would obstruct a hole or join separate features.
    InsufficientClearance,
    /// The available centre lines did not cover the whole feature.
    Incomplete,
}

/// How a preview should distinguish a changed width from a lost feature.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Level {
    /// Material was retained.
    Note,
    /// Material was omitted.
    Warning,
}

/// A single feature affected on a run of consecutive layers.
#[derive(Debug, Eq, PartialEq)]
pub struct Detail {
    /// Why the path differs from the section.
    pub change: DetailChange,
    /// Representative location on the first layer.
    pub at: Point,
    /// One-based start of the run.
    pub first_layer: usize,
    /// One-based inclusive end of the run.
    pub last_layer: usize,
}

impl Detail {
    /// Distinguish a printable adjustment from a missing detail.
    pub fn level(&self) -> Level {
        match self.change {
            DetailChange::Widened => Level::Note,
            DetailChange::BelowMinimum
            | DetailChange::InsufficientClearance
            | DetailChange::Incomplete => Level::Warning,
        }
    }
}

/// Wall paths and the still unfilled area of one layer.
#[derive(Debug, Eq, PartialEq)]
pub struct WallLayer {
    /// Lower boundary of the layer.
    pub bottom: Microns,
    /// Print height.
    pub top: Microns,
    /// Exterior walls before interior passes.
    pub walls: Arc<[Extrusion]>,
    /// Material left for solid or sparse fill.
    pub interior: Arc<[Region]>,
}

#[derive(Default)]
struct Placement {
    walls: Vec<Extrusion>,
    interior: Vec<Region>,
}

/// The output of wall placement for a single mesh.
#[derive(Debug, Eq, PartialEq)]
pub struct WallPlan {
    /// Walls and interior in input layer order.
    pub layers: Vec<WallLayer>,
    /// Changes grouped across adjacent layers.
    pub details: Vec<Detail>,
}

/// Failure to plan walls; no partial path list is returned.
#[derive(Debug, Eq, Error, PartialEq)]
pub enum WallError {
    /// A replacement step supplied an invalid or out-of-range section.
    #[error("invalid section at layer {0}")]
    InvalidSection(usize),
    /// No printable material remained after resolving narrow details.
    #[error("no printable walls")]
    Empty,
    /// The geometry exceeded the work or output budget.
    #[error("wall plan too complex")]
    Limit,
    /// A layer exceeded its bounded local diagram work or temporary storage.
    #[error("wall network too complex on layer {0}")]
    ComplexLayer(usize),
    /// The caller cancelled the step.
    #[error("cancelled")]
    Cancelled,
}

/// Place walls around each outside and hole, leaving separate interiors for fill.
///
/// # Errors
///
/// Returns a [`WallError`] on cancellation, unbounded or invalid input, or no
/// printable material. Checkpoints report the number of fully planned layers.
pub async fn walls(
    sections: &[Section],
    settings: WallSettings,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<WallPlan, WallError> {
    let total = sections.len();
    if total > MAX_LAYERS {
        return Err(WallError::Limit);
    }
    let mut layers = Vec::<WallLayer>::with_capacity(total);
    let mut details = narrow::Details::new(settings.minimum_feature);
    let mut budget = Budget::default();
    for (done, section) in sections.iter().enumerate() {
        let progress = Progress::Layers { done, total };
        if checkpoint(progress).await.is_break() {
            return Err(WallError::Cancelled);
        }
        budget.validate(section, done + 1)?;
        // Placement depends only on XY and the settings shared by this plan.
        // Keep Z, cancellation and the run of located warnings layer-specific.
        if let Some(previous) = layers.last()
            && sections[done - 1].regions == section.regions
        {
            details.repeat(done + 1, &mut budget)?;
            layers.push(WallLayer {
                bottom: section.bottom,
                top: section.top,
                walls: Arc::clone(&previous.walls),
                interior: Arc::clone(&previous.interior),
            });
            continue;
        }
        let (mut layer, narrow) = place(
            &section.regions,
            settings,
            progress,
            &mut checkpoint,
            &mut budget,
        )
        .await?;
        let mut work = narrow::Work {
            progress,
            budget: &mut budget,
            checkpoint: &mut checkpoint,
        };
        details
            .resolve(narrow, &section.regions, &mut layer.walls, &mut work)
            .await?;
        layers.push(WallLayer {
            bottom: section.bottom,
            top: section.top,
            walls: layer.walls.into(),
            interior: layer.interior.into(),
        });
    }
    if checkpoint(Progress::Layers { done: total, total })
        .await
        .is_break()
    {
        return Err(WallError::Cancelled);
    }
    if layers.iter().all(|layer| layer.walls.is_empty()) {
        return Err(WallError::Empty);
    }
    Ok(WallPlan {
        layers,
        details: details.finish(),
    })
}

async fn place(
    regions: &[Region],
    settings: WallSettings,
    progress: Progress,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
    budget: &mut Budget,
) -> Result<(Placement, Vec<narrow::Candidate>), WallError> {
    let mut layer = Placement::default();
    let mut narrow = Vec::new();
    for (island, region) in regions.iter().enumerate() {
        budget.checkpoint(progress, checkpoint).await?;
        let mut split = separate(region, settings, budget)?;
        if split.remainder.is_empty() {
            layer.loops(std::slice::from_ref(region), 0, settings, budget)?;
        } else if !split.wide.is_empty() {
            let tapered = packing::prepare_mask(&mut split, region, settings);
            let first = narrow.len();
            narrow::branches(region, &split.wide, island, settings, budget, &mut narrow)?;
            // If only unprintable corner tips lie beyond the mask, let
            // the original mitres reach them instead of blunting the loops.
            if narrow.len() == first {
                layer.loops(std::slice::from_ref(region), 0, settings, budget)?;
            } else if tapered {
                layer.loops(&split.wide, 0, settings, budget)?;
            } else {
                layer.loops(&split.core, settings.opening().0, settings, budget)?;
            }
        } else {
            for feature in split.remainder {
                budget.checkpoint(progress, checkpoint).await?;
                narrow::candidates(feature, island, settings, budget, &mut narrow)?;
            }
        }
    }
    Ok((layer, narrow))
}

struct Opening {
    core: Vec<Region>,
    wide: Vec<Region>,
    remainder: Vec<Region>,
}

fn separate(
    region: &Region,
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<Opening, WallError> {
    let input = std::slice::from_ref(region);
    // Only open the parts that can hold both shells and printable fill.
    let radius = settings.opening().0;
    let mut core = polygon::offset(input, Microns(-radius));
    budget.work(&core)?;
    packing::stabilize_fill(&mut core, settings);
    let wide = polygon::wall_offset(&core, Microns(radius));
    budget.work(&wide)?;
    // A core only a few grid cells across may lose the direction of
    // its sides. Don't infer new corners from it on a compact island.
    if !wide.is_empty() && narrow::compact(region, settings.fill_threshold(), settings) {
        return Ok(Opening {
            core,
            wide,
            remainder: Vec::new(),
        });
    }
    let mut remainder = polygon::difference(input, &wide);
    budget.work(&remainder)?;
    // A pair of rounded offsets can leave a sliver a few grid steps
    // thick on curves. Never discard a detached tiny island this way.
    if !wide.is_empty() {
        remainder.retain(|feature| settings.significant(feature));
    }
    Ok(Opening {
        core,
        wide,
        remainder,
    })
}

impl Placement {
    fn loops(
        &mut self,
        wide: &[Region],
        opening: i32,
        settings: WallSettings,
        budget: &mut Budget,
    ) -> Result<(), WallError> {
        let mut inset = -opening;
        let offset = if opening > 0 {
            polygon::wall_offset
        } else {
            polygon::offset
        };
        for pass in 0..settings.count {
            let distance = inset + (settings.width.0 + 1) / 2;
            let mut paths = offset(wide, Microns(-distance));
            if opening > 0 {
                polygon::retain_printable_loops(&mut paths, settings.minimum_line);
            }
            if paths.is_empty() {
                break;
            }
            budget.retain(&paths)?;
            let role = if pass == 0 {
                Role::OuterWall
            } else {
                Role::InnerWall
            };
            let rings = paths
                .into_iter()
                .flat_map(|r| std::iter::once(r.boundary).chain(r.holes));
            self.walls.extend(
                rings.map(|ring| Extrusion::uniform(role, Path::Closed(ring), settings.width)),
            );
            inset += settings.width.0;
        }
        let mut interior = offset(wide, Microns(-inset));
        interior.retain(|r| r.fits(settings.minimum_line));
        budget.retain(&interior)?;
        self.interior.extend(interior);
        Ok(())
    }
}

#[derive(Default)]
struct Budget {
    layer: usize,
    work: usize,
    points: usize,
    paths: usize,
    last_yield: usize,
}

// Allow the busiest section from the contour stage, and bound the cost of
// repeated offsets and segment comparisons independently of output size.
const MAX_PLANE_POINTS: usize = 65_536;
const MAX_WORK: usize = 20_000_000;
// A crowded plate can take much longer than an ordinary layer. Offer
// checkpoints between islands and details too, not just at each new Z.
const CHUNK: usize = 1024;
// 192 MB of XY and bead widths plus at most 1M path headers and allocations.
const MAX_POINTS: usize = 16_000_000;
const MAX_PATHS: usize = 1_000_000;

impl Budget {
    async fn checkpoint(
        &mut self,
        progress: Progress,
        checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
    ) -> Result<(), WallError> {
        if self.work - self.last_yield >= CHUNK {
            self.last_yield = self.work;
            if checkpoint(progress).await.is_break() {
                return Err(WallError::Cancelled);
            }
        }
        Ok(())
    }

    fn validate(&mut self, section: &Section, layer: usize) -> Result<(), WallError> {
        self.work = 0;
        self.last_yield = 0;
        self.layer = layer;
        self.work(&section.regions)?;
        for ring in section.regions.iter().flat_map(Region::rings) {
            if ring.len() < 3
                || ring.iter().any(|p| {
                    !(-EXTENT..=EXTENT).contains(&p.x.0) || !(-EXTENT..=EXTENT).contains(&p.y.0)
                })
            {
                return Err(WallError::InvalidSection(layer));
            }
        }
        Ok(())
    }

    fn work(&mut self, regions: &[Region]) -> Result<(), WallError> {
        let count = regions
            .iter()
            .flat_map(Region::rings)
            .map(Vec::len)
            .sum::<usize>();
        if count > MAX_PLANE_POINTS {
            return Err(WallError::Limit);
        }
        self.charge(count)
    }

    fn charge(&mut self, count: usize) -> Result<(), WallError> {
        self.work = self.work.checked_add(count).ok_or(WallError::Limit)?;
        if self.work > MAX_WORK {
            return Err(WallError::ComplexLayer(self.layer));
        }
        Ok(())
    }

    fn retain(&mut self, regions: &[Region]) -> Result<(), WallError> {
        let before = self.work;
        self.work(regions)?;
        self.retain_paths(
            regions.iter().flat_map(Region::rings).count(),
            self.work - before,
        )
    }

    fn retain_paths(&mut self, paths: usize, points: usize) -> Result<(), WallError> {
        self.paths += paths;
        self.points += points;
        if self.points > MAX_POINTS || self.paths > MAX_PATHS {
            return Err(WallError::Limit);
        }
        Ok(())
    }
}
