//! Partial-density paths. Pitch controls ordinary fill; small residual regions
//! that cannot fit a pitch can use a reduced-flow long stroke or contour.

use std::ops::ControlFlow;

use super::{InfillPath, InfillPattern, InfillSettings, append, mask};
use crate::extrusion::FULL_FLOW;
use crate::solids::hatch::{Axis, Hatch, Pitch};
use crate::{Extrusion, Microns, Path, Progress, Region, Role, SolidError};

const ROLE: Role = Role::SparseInfill;

pub(super) async fn fill(
    region: &Region,
    settings: InfillSettings,
    axis: Axis,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    paths: &mut Vec<InfillPath>,
) -> Result<(), SolidError> {
    let width = settings.beads.width();
    // Keep narrow wall interiors lengthwise, including round bands, rather
    // than drawing a series of short transverse strokes through them.
    if mask::inset(region, width.0.max(mask::clearance(width.0)), hatch)
        .await?
        .is_empty()
    {
        return hatch
            .dense(
                region,
                settings.beads,
                axis,
                ROLE,
                append(paths, u16::from(settings.density) * (FULL_FLOW / 100)),
            )
            .await;
    }
    let density = i32::from(settings.density);
    let shares = if settings.pattern == InfillPattern::Grid {
        200
    } else {
        100
    };
    let pitch = Pitch {
        width,
        step: (width.0 * shares + density / 2) / density,
    };
    match settings.pattern {
        InfillPattern::Concentric => {
            concentric(region, pitch, settings.density, hatch, paths).await
        }
        InfillPattern::Grid => linear(region, &[Axis::X, Axis::Y], pitch, hatch, paths).await,
        InfillPattern::Rectilinear => linear(region, &[axis], pitch, hatch, paths).await,
    }
}

async fn linear(
    region: &Region,
    axes: &[Axis],
    pitch: Pitch,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    paths: &mut Vec<InfillPath>,
) -> Result<(), SolidError> {
    let radius = mask::clearance(pitch.width.0);
    let domain = mask::inset(region, radius, hatch).await?;
    for &axis in axes {
        for island in &domain {
            let (low, high) = axis.span(island);
            let span = high - low;
            // A fractional last band shares its material across the family.
            // For this budget include the margins removed on both sides of
            // the centre domain. On a whole number of pitches flow is normal.
            let band = i128::from(pitch.rows(span)) * i128::from(pitch.step);
            let flow = flow_scale(i128::from(span + 2 * radius), band);
            hatch
                .periodic(island, axis, pitch, ROLE, append(paths, flow))
                .await?;
        }
    }
    Ok(())
}

async fn concentric(
    region: &Region,
    pitch: Pitch,
    density: u8,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    paths: &mut Vec<InfillPath>,
) -> Result<(), SolidError> {
    let radius = mask::clearance(pitch.width.0);
    let mut distance = radius.max((pitch.step + 1) / 2);
    let mut rings = mask::inset(region, distance, hatch).await?;
    if rings.is_empty() {
        rings = mask::inset(region, radius, hatch).await?;
        let length = rings
            .iter()
            .flat_map(Region::rings)
            .map(|ring| perimeter(ring))
            .sum::<i128>();
        let requested = mask::twice_area(region) * i128::from(density);
        return loops(
            rings,
            pitch.width,
            flow_scale(requested, (200 * length * i128::from(pitch.width.0)).max(1)),
            hatch,
            paths,
        );
    }
    while !rings.is_empty() {
        loops(rings, pitch.width, FULL_FLOW, hatch, paths)?;
        // Start every offset at the same mask to avoid accumulating rounding
        // across hundreds of concentric passes.
        distance += pitch.step;
        rings = mask::inset(region, distance, hatch).await?;
    }
    Ok(())
}

fn loops(
    rings: Vec<Region>,
    width: Microns,
    flow: u16,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    paths: &mut Vec<InfillPath>,
) -> Result<(), SolidError> {
    for ring in rings
        .into_iter()
        .flat_map(|r| std::iter::once(r.boundary).chain(r.holes))
    {
        hatch.budget.path(ring.len())?;
        append(paths, flow)(Extrusion::uniform(ROLE, Path::Closed(ring), width));
    }
    Ok(())
}

fn perimeter(ring: &[crate::Point]) -> i128 {
    ring.iter()
        .zip(ring.iter().cycle().skip(1))
        .map(|(a, b)| {
            let dx = i128::from(a.x.0 - b.x.0);
            let dy = i128::from(a.y.0 - b.y.0);
            (dx * dx + dy * dy).isqrt()
        })
        .sum()
}

fn flow_scale(n: i128, d: i128) -> u16 {
    let full = i128::from(FULL_FLOW);
    let scaled = ((n * full + d / 2) / d).clamp(1, full);
    u16::try_from(scaled).expect("flow scale at most 100 percent")
}
