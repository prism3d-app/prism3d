//! Plan closed wall loops and resolve narrow material before infill.

mod narrow;
mod settings;

use std::ops::ControlFlow;

use thiserror::Error;

use crate::{Microns, Point, Progress, Region, Section, polygon};
pub use settings::{WallSettings, WallSettingsError};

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

/// A continuous line of material with a uniform bead width.
#[derive(Debug, Eq, PartialEq)]
pub struct Extrusion {
    /// Purpose of this path.
    pub role: Role,
    /// Requested bead width.
    pub width: Microns,
    /// Centre line, without travel moves.
    pub path: Path,
}

/// The outcome for material too narrow for the requested walls.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DetailChange {
    /// One minimum-width stroke replaces a narrower feature.
    Widened,
    /// The feature is smaller than the configured minimum.
    BelowMinimum,
    /// A widened stroke would obstruct a hole or join separate features.
    InsufficientClearance,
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
            DetailChange::BelowMinimum | DetailChange::InsufficientClearance => Level::Warning,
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
    pub walls: Vec<Extrusion>,
    /// Material left for solid or sparse fill.
    pub interior: Vec<Region>,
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
    if total > 10_000 {
        return Err(WallError::Limit);
    }
    let mut layers = Vec::with_capacity(total);
    let mut details = narrow::Details::default();
    let mut budget = Budget::default();
    for (done, section) in sections.iter().enumerate() {
        if checkpoint(Progress::Layers { done, total })
            .await
            .is_break()
        {
            return Err(WallError::Cancelled);
        }
        budget.validate(section, done + 1)?;
        let mut layer = WallLayer {
            bottom: section.bottom,
            top: section.top,
            walls: Vec::new(),
            interior: Vec::new(),
        };
        let mut narrow = Vec::new();
        for (island, region) in section.regions.iter().enumerate() {
            layer.place(region, island, settings, &mut narrow, &mut budget)?;
        }
        details.resolve(
            done + 1,
            narrow,
            &section.regions,
            &mut layer.walls,
            &mut budget,
        )?;
        layers.push(layer);
    }
    if layers.iter().all(|layer| layer.walls.is_empty()) {
        return Err(WallError::Empty);
    }
    Ok(WallPlan {
        layers,
        details: details.finish(),
    })
}

impl WallLayer {
    fn place(
        &mut self,
        region: &Region,
        island: usize,
        settings: WallSettings,
        narrow: &mut Vec<narrow::Candidate>,
        budget: &mut Budget,
    ) -> Result<(), WallError> {
        let input = std::slice::from_ref(region);
        let width = settings.width.0;
        // Opening by one width leaves areas that fit a pair of lines.
        // One grid step keeps a band exactly two lines wide from collapsing.
        let radius = width - 1;
        let core = polygon::offset(input, Microns(-radius));
        budget.work(&core)?;
        let wide = polygon::offset(&core, Microns(radius));
        let remainder = polygon::difference(input, &wide);
        for feature in remainder {
            narrow.push(narrow::candidate(feature, island, settings, budget)?);
        }
        self.loops(&wide, settings, budget)
    }

    fn loops(
        &mut self,
        wide: &[Region],
        settings: WallSettings,
        budget: &mut Budget,
    ) -> Result<(), WallError> {
        if wide.is_empty() {
            return Ok(());
        }
        let mut inset = 0;
        for pass in 0..settings.count {
            let distance = inset + (settings.width.0 + 1) / 2;
            let paths = polygon::offset(wide, Microns(-distance));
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
            self.walls.extend(rings.map(|ring| Extrusion {
                role,
                width: settings.width,
                path: Path::Closed(ring),
            }));
            inset += settings.width.0;
        }
        let interior = polygon::offset(wide, Microns(-inset));
        budget.retain(&interior)?;
        self.interior.extend(interior);
        Ok(())
    }
}

#[derive(Default)]
struct Budget {
    work: usize,
    points: usize,
}

impl Budget {
    fn validate(&mut self, section: &Section, layer: usize) -> Result<(), WallError> {
        self.work(&section.regions)?;
        for ring in section.regions.iter().flat_map(Region::rings) {
            if ring.len() < 3
                || ring
                    .iter()
                    .any(|p| p.x.0.unsigned_abs() > 10_000_000 || p.y.0.unsigned_abs() > 10_000_000)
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
        // Bound the largest individual polygon operation and the total work.
        if count > 65_536 || self.work + count > 128_000_000 {
            return Err(WallError::Limit);
        }
        self.work += count;
        Ok(())
    }

    fn retain(&mut self, regions: &[Region]) -> Result<(), WallError> {
        let before = self.work;
        self.work(regions)?;
        self.points += self.work - before;
        if self.points > 24_000_000 {
            return Err(WallError::Limit);
        }
        Ok(())
    }
}
