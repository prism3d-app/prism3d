//! Plan closed wall loops and resolve narrow material before infill.

mod narrow;
mod settings;

use std::ops::ControlFlow;
use std::sync::Arc;

use thiserror::Error;

use crate::cut::{EXTENT, MAX_LAYERS};
use crate::{Extrusion, Microns, Path, Point, Progress, Region, Role, Section, polygon};
pub use settings::{WallSettings, WallSettingsError};

/// The outcome for material too narrow for the requested walls.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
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
        details.resolve(
            done + 1,
            narrow,
            &section.regions,
            &mut layer.walls,
            &mut budget,
        )?;
        layers.push(WallLayer {
            bottom: section.bottom,
            top: section.top,
            walls: layer.walls.into(),
            interior: layer.interior.into(),
        });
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
        let split = separate(region, settings.width, budget)?;
        if split.remainder.is_empty() {
            layer.loops(std::slice::from_ref(region), 0, settings, budget)?;
        } else if !split.wide.is_empty() {
            narrow::branches(region, &split.wide, island, settings, budget, &mut narrow)?;
            // Offset directly from the opening's core. Re-insetting the
            // expansion amplifies micron-length bevels into extra loops.
            layer.loops(&split.core, settings.width.0 - 1, settings, budget)?;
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

fn separate(region: &Region, width: Microns, budget: &mut Budget) -> Result<Opening, WallError> {
    let input = std::slice::from_ref(region);
    // Opening by one width leaves areas that fit a pair of lines.
    // One grid step keeps a band exactly two lines wide from collapsing.
    let radius = width.0 - 1;
    let core = polygon::offset(input, Microns(-radius));
    budget.work(&core)?;
    let wide = polygon::offset(&core, Microns(radius));
    budget.work(&wide)?;
    let mut remainder = polygon::difference(input, &wide);
    budget.work(&remainder)?;
    // A pair of rounded offsets can leave a sliver a few grid steps
    // thick on curves. Never discard a detached tiny island this way.
    if !wide.is_empty() {
        let corners = corners(&region.boundary);
        remainder.retain(|feature| {
            !is_clipped_tip(feature, &corners)
                && !polygon::offset(std::slice::from_ref(feature), ROUNDING_INSET).is_empty()
        });
    }
    Ok(Opening {
        core,
        wide,
        remainder,
    })
}

// A mitre clipped below 45 degrees is not a new feature. At a convex
// corner the angle is under 45 degrees exactly when 0 < cross < dot.
fn corners(ring: &[Point]) -> std::collections::BTreeMap<Point, bool> {
    let mut corners = std::collections::BTreeMap::new();
    let n = ring.len();
    for i in 0..n {
        let (a, b, c) = (ring[i], ring[(i + 1) % n], ring[(i + 2) % n]);
        let (x, y) = (i64::from(c.x.0 - b.x.0), i64::from(c.y.0 - b.y.0));
        let (u, v) = (i64::from(a.x.0 - b.x.0), i64::from(a.y.0 - b.y.0));
        let cross = x * v - y * u;
        corners.insert(b, cross > 0 && cross < x * u + y * v);
    }
    corners
}

// A pointed rib also includes the shoulders where it joins the body.
// Only ignore the isolated tip of an otherwise wide polygon.
fn is_clipped_tip(feature: &Region, corners: &std::collections::BTreeMap<Point, bool>) -> bool {
    let mut original = feature.boundary.iter().filter_map(|p| corners.get(p));
    original.next() == Some(&true) && original.next().is_none() && feature.holes.is_empty()
}

impl Placement {
    fn loops(
        &mut self,
        wide: &[Region],
        opening: i32,
        settings: WallSettings,
        budget: &mut Budget,
    ) -> Result<(), WallError> {
        if wide.is_empty() {
            return Ok(());
        }
        let mut inset = -opening;
        for pass in 0..settings.count {
            let distance = inset + (settings.width.0 + 1) / 2;
            let mut paths = polygon::offset(wide, Microns(-distance));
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
        let mut interior = polygon::offset(wide, Microns(-inset));
        let half = Microns(-(settings.minimum_line.0 - 1) / 2);
        interior.retain(|r| !polygon::offset(std::slice::from_ref(r), half).is_empty());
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

// Erosion and expansion each round to the grid, once in each dimension.
const ROUNDING_INSET: Microns = Microns(-2);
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
