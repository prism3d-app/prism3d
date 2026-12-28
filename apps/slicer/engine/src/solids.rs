//! Classify and fill horizontal shells using the actual stack of wall interiors.

mod hatch;

use std::ops::ControlFlow;

use thiserror::Error;

use crate::cut::{EXTENT, MAX_LAYERS, Segment};
use crate::{Extrusion, Microns, Progress, Region, Section, WallLayer, WallSettings, polygon};

/// Depth measured inward from one exposed face.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ShellDepth {
    /// Includes the exposed layer. Zero disables the face even with a minimum.
    pub layers: u16,
    /// Extend beyond the count until the actual stack reaches this thickness.
    pub minimum: Microns,
}

/// Independent top and bottom depths and the validated bead settings.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SolidSettings {
    /// Solid layers ending at an exposed top.
    pub top: ShellDepth,
    /// Solid layers starting at an exposed bottom.
    pub bottom: ShellDepth,
    /// Use the same width limits as the walls. The wall count does not apply.
    pub beads: WallSettings,
}

/// Dense paths and the regions available for the next step at one Z.
#[derive(Debug, Eq, PartialEq)]
pub struct SolidLayer {
    /// Lower boundary, including the actual first-layer height.
    pub bottom: Microns,
    /// Upper boundary of the layer.
    pub top: Microns,
    /// Top, bottom and internal solid moves, each printed once.
    pub lines: Vec<Extrusion>,
    /// Enabled top surface with no model directly above, for ironing.
    pub exposed_top: Vec<Region>,
    /// Enabled bottom face not already assigned to an exposed top.
    pub exposed_bottom: Vec<Region>,
    /// All dense material, including both faces and their backing.
    pub solid: Vec<Region>,
    /// Remaining space for sparse infill, excluding walls and both shells.
    pub interior: Vec<Region>,
}

/// Failure to classify or fill all layers.
#[derive(Debug, Eq, Error, PartialEq)]
pub enum SolidError {
    /// Adjacent sections would generate too many intersections.
    #[error(transparent)]
    Crossings(#[from] crate::Limit),
    /// A solid band cannot be divided into legal bead widths.
    #[error("no printable solid width at {point:?} on layer {layer}")]
    Width {
        /// One-based layer number.
        layer: usize,
        /// Start of the affected boundary.
        point: crate::Point,
    },
    /// The narrow bead solver could not finish within its local budget.
    #[error(transparent)]
    Strip(#[from] crate::WallError),
    /// The minimum shell thickness is outside the supported range.
    #[error("invalid minimum shell thickness")]
    InvalidThickness,
    /// Sections and walls must describe the same ordered layer stack.
    #[error("mismatched section and wall layers")]
    Mismatch,
    /// A replacement step returned invalid geometry.
    #[error("invalid polygon on layer {0}")]
    InvalidRegion(usize),
    /// Too much input, intermediate work or retained geometry.
    #[error("solid layer budget exceeded")]
    Limit,
    /// The caller stopped the step.
    #[error("cancelled")]
    Cancelled,
}

/// Fill horizontal shells in the area not already occupied by walls.
///
/// The wall interior of each neighbour bounds the area safe to leave sparse.
/// This reaches under walls on shallow slopes. The original section above,
/// not that smaller interior, determines whether the top is exposed to ironing.
///
/// # Errors
///
/// Returns [`SolidError`] for inconsistent layers, invalid polygons or
/// thicknesses, exceeded limits or cancellation. Never returns a partial stack.
pub async fn solids(
    sections: &[Section],
    layers: &[WallLayer],
    settings: SolidSettings,
    mut checkpoint: impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<SolidLayer>, SolidError> {
    let total = layers.len();
    if sections.len() != total || layers.is_empty() {
        return Err(SolidError::Mismatch);
    }
    if total > MAX_LAYERS {
        return Err(SolidError::Limit);
    }
    for face in [settings.top, settings.bottom] {
        if !(0..=EXTENT).contains(&face.minimum.0) {
            return Err(SolidError::InvalidThickness);
        }
    }
    let mut budget = validate_stack(sections, layers, &mut checkpoint).await?;
    let mut result = Vec::with_capacity(total);
    for done in 0..total {
        let progress = Progress::Layers { done, total };
        check(progress, &mut checkpoint).await?;
        let mut interior = layers[done].interior.to_vec();
        retain_sparse(
            &mut interior,
            layers[done + 1..].iter(),
            settings.top,
            &mut budget,
            progress,
            &mut checkpoint,
        )
        .await?;
        retain_sparse(
            &mut interior,
            layers[..done].iter().rev(),
            settings.bottom,
            &mut budget,
            progress,
            &mut checkpoint,
        )
        .await?;
        let mut plan = classify(done, sections, layers, interior, settings, &mut budget)?;
        hatch::fill(
            &mut plan,
            settings.beads,
            done,
            total,
            &mut budget,
            &mut checkpoint,
        )
        .await?;
        result.push(plan);
    }
    check(Progress::Layers { done: total, total }, &mut checkpoint).await?;
    Ok(result)
}

// Neighbour comparisons can look ahead to the last layer. Check the
// entire stack before using any of its coordinates in polygon operations.
async fn validate_stack(
    sections: &[Section],
    layers: &[WallLayer],
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Budget, SolidError> {
    let mut budget = Budget::default();
    let mut bottom = Microns(0);
    let progress = Progress::Layers {
        done: 0,
        total: layers.len(),
    };
    for (i, (section, layer)) in sections.iter().zip(layers).enumerate() {
        if section.top != layer.top
            || section.bottom != layer.bottom
            || layer.top <= layer.bottom
            || layer.bottom != bottom
        {
            return Err(SolidError::Mismatch);
        }
        check(progress, checkpoint).await?;
        budget.validate(i + 1, &layer.interior)?;
        budget.validate(i + 1, &section.regions)?;
        bottom = layer.top;
    }
    Ok(budget)
}

async fn check(
    progress: Progress,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<(), SolidError> {
    if checkpoint(progress).await.is_break() {
        return Err(SolidError::Cancelled);
    }
    Ok(())
}

fn classify(
    i: usize,
    sections: &[Section],
    layers: &[WallLayer],
    interior: Vec<Region>,
    settings: SolidSettings,
    budget: &mut Budget,
) -> Result<SolidLayer, SolidError> {
    let layer = &layers[i];
    let input = &layer.interior;
    let required = polygon::difference(input, &interior);
    budget.work(&required)?;
    let (solid, interior) = allocate(input, &required, interior, settings.beads, budget)?;
    let exposed_top = exposed(&solid, sections.get(i + 1), settings.top, budget)?;
    let below = i.checked_sub(1).map(|j| &sections[j]);
    let bottom = exposed(&solid, below, settings.bottom, budget)?;
    budget.work(&bottom)?;
    budget.work(&exposed_top)?;
    budget.bound(&bottom, &exposed_top)?;
    let exposed_bottom = polygon::difference(&bottom, &exposed_top);
    for part in [&solid, &interior, &exposed_top, &exposed_bottom] {
        budget.retain(part)?;
    }
    Ok(SolidLayer {
        bottom: layer.bottom,
        top: layer.top,
        solid,
        interior,
        exposed_top,
        exposed_bottom,
        lines: vec![],
    })
}

// Give a sub-bead strip backing from unassigned material. Remove the
// same footprint from the remaining area, never from a hole or wall.
fn allocate(
    available: &[Region],
    required: &[Region],
    mut rest: Vec<Region>,
    beads: WallSettings,
    budget: &mut Budget,
) -> Result<(Vec<Region>, Vec<Region>), SolidError> {
    if rest.is_empty() {
        return Ok((available.to_vec(), rest));
    }
    if required.is_empty() {
        return Ok((vec![], rest));
    }
    budget.work(&rest)?;
    let minimum = beads.minimum_line();
    let thin: Vec<_> = required
        .iter()
        .filter(|r| !r.fits(minimum))
        .cloned()
        .collect();
    if !thin.is_empty() {
        let extra = polygon::offset(&thin, minimum);
        budget.work(&extra)?;
        budget.bound(&rest, &extra)?;
        rest = polygon::difference(&rest, &extra);
        budget.work(&rest)?;
    }
    rest.retain(|r| r.fits(minimum));
    let assigned = polygon::difference(available, &rest);
    budget.work(&assigned)?;
    Ok((assigned, rest))
}

fn exposed(
    solid: &[Region],
    neighbour: Option<&Section>,
    depth: ShellDepth,
    budget: &mut Budget,
) -> Result<Vec<Region>, SolidError> {
    if depth.layers == 0 {
        return Ok(vec![]);
    }
    match neighbour {
        Some(s) => {
            budget.bound(solid, &s.regions)?;
            Ok(polygon::difference(solid, &s.regions))
        }
        None => Ok(solid.to_vec()),
    }
}

// Leave a column sparse only if all the intervening interiors cover
// it. Before testing each neighbour, `height` excludes this layer:
// if the next layer is missing, this layer supplies the last bead.
async fn retain_sparse<'a>(
    covered: &mut Vec<Region>,
    mut neighbours: impl Iterator<Item = &'a WallLayer>,
    depth: ShellDepth,
    budget: &mut Budget,
    progress: Progress,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<(), SolidError> {
    if depth.layers == 0 {
        return Ok(());
    }
    let mut height = 0;
    let mut count = 0;
    while !covered.is_empty() && (count < depth.layers || height < depth.minimum.0) {
        let Some(next) = neighbours.next() else {
            covered.clear();
            break;
        };
        budget.charge(1)?;
        budget.work(&next.interior)?;
        check(progress, checkpoint).await?;
        if covered.as_slice() != next.interior.as_ref() {
            budget.work(covered)?;
            budget.bound(covered, &next.interior)?;
            *covered = polygon::intersect(covered, &next.interior);
            budget.work(covered)?;
        }
        height += next.top.0 - next.bottom.0;
        count += 1;
    }
    Ok(())
}

// Bound comparisons and retained storage separately: highly detailed sections
// can have many edges but little fill; broad flat faces have the opposite cost.
const MAX_WORK: usize = 256_000_000;
const MAX_VERTICES: usize = 16_000_000;
const MAX_LINES: usize = 2_000_000;

#[derive(Default)]
struct Budget {
    work: usize,
    vertices: usize,
    lines: usize,
}

impl Budget {
    // Even simple disjoint islands can cross a quadratic number of
    // edges on the next plane. Use the contour sweep before overlay.
    fn bound(&mut self, a: &[Region], b: &[Region]) -> Result<(), SolidError> {
        if a.is_empty() || b.is_empty() {
            return Ok(());
        }
        let edges = a
            .iter()
            .chain(b)
            .flat_map(Region::rings)
            .flat_map(|ring| {
                ring.iter()
                    .zip(ring.iter().cycle().skip(1))
                    .map(|(&from, &to)| Segment { from, to })
            })
            .collect::<Vec<_>>();
        self.charge(edges.len())?;
        crate::join::bound_crossings(&edges)?;
        Ok(())
    }

    fn validate(&mut self, layer: usize, regions: &[Region]) -> Result<(), SolidError> {
        self.work(regions)?;
        let inside = |p: &crate::Point| {
            (-EXTENT..=EXTENT).contains(&p.x.0) && (-EXTENT..=EXTENT).contains(&p.y.0)
        };
        for (i, ring) in regions.iter().flat_map(|region| region.rings().enumerate()) {
            let signed = polygon::twice_area(ring);
            if signed == 0 || (signed > 0) != (i == 0) || !ring.iter().all(inside) {
                return Err(SolidError::InvalidRegion(layer));
            }
        }
        Ok(())
    }

    fn work(&mut self, regions: &[Region]) -> Result<(), SolidError> {
        let count = regions
            .iter()
            .flat_map(Region::rings)
            .map(Vec::len)
            .sum::<usize>();
        if count > 65_536 {
            return Err(SolidError::Limit);
        }
        self.charge(count)
    }

    fn charge(&mut self, count: usize) -> Result<(), SolidError> {
        self.work = self.work.checked_add(count).ok_or(SolidError::Limit)?;
        if self.work > MAX_WORK {
            return Err(SolidError::Limit);
        }
        Ok(())
    }

    fn retain(&mut self, regions: &[Region]) -> Result<(), SolidError> {
        let before = self.work;
        self.work(regions)?;
        self.retain_points(self.work - before)
    }

    fn retain_points(&mut self, count: usize) -> Result<(), SolidError> {
        self.vertices += count;
        if self.vertices > MAX_VERTICES {
            return Err(SolidError::Limit);
        }
        Ok(())
    }
}
