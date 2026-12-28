//! Bound offset work before passing possible splits to the polygon library.

use std::ops::ControlFlow;

use crate::cut::Segment;
use crate::solids::hatch::{Axis, Hatch};
use crate::{Microns, Point, Progress, Region, SolidError, polygon};

pub(super) fn twice_area(region: &Region) -> i128 {
    region.rings().map(|ring| polygon::twice_area(ring)).sum()
}

pub(super) fn clearance(width: i32) -> i32 {
    // Half a bead, rounded out, plus two cells for offset and hatch rounding.
    (width + 1) / 2 + 2
}

pub(super) async fn inset(
    region: &Region,
    distance: i32,
    hatch: &mut Hatch<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
) -> Result<Vec<Region>, SolidError> {
    hatch.check().await?;
    if [Axis::X, Axis::Y].into_iter().any(|axis| {
        let (low, high) = axis.span(region);
        high - low <= 2 * distance
    }) {
        return Ok(vec![]);
    }
    let input = std::slice::from_ref(region);
    hatch.budget.work(input)?;
    // The span check bounds distance below EXTENT, so even the expanded
    // boxes stay within ±4 * EXTENT + 2. The 45° mitre reaches <3 radii.
    // Charge the possible intersections of generated edges via their source
    // boxes. This can reject a dense near-contact even if it would not split.
    let pad = 3 * distance + 2;
    let boxes = region
        .rings()
        .flat_map(|ring| ring.iter().zip(ring.iter().cycle().skip(1)))
        .map(|(a, b)| expanded_box(*a, *b, pad))
        .collect::<Vec<_>>();
    hatch.budget.charge(crate::join::count_crossings(&boxes)?)?;
    let inner = polygon::offset(input, Microns(-distance));
    hatch.budget.work(&inner)?;
    Ok(inner)
}

fn expanded_box(a: Point, b: Point, pad: i32) -> Segment {
    Segment {
        from: Point {
            x: Microns(a.x.0.min(b.x.0) - pad),
            y: Microns(a.y.0.min(b.y.0) - pad),
        },
        to: Point {
            x: Microns(a.x.0.max(b.x.0) + pad),
            y: Microns(a.y.0.max(b.y.0) + pad),
        },
    }
}
