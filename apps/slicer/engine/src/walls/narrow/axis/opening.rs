//! A one-line band with a hole can widen away from the hole. Move the
//! shared node, not just the widened segment, so there is no break at
//! the threshold. Final clearance still checks the full swept bead.

use super::{Bounds, Budget, Edge, Index, Point, Span, V, WallError};
use crate::{Microns, WallSettings};
use num_traits::ToPrimitive;
use std::collections::BTreeMap;

pub(super) fn protect(
    spans: &mut [Span],
    region: &super::Region,
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let [hole] = region.holes.as_slice() else {
        return Ok(());
    };
    if !spans.iter().any(|s| s.width < settings.minimum_line)
        || !spans
            .iter()
            .all(|s| s.width >= settings.minimum_feature && s.count == 1)
    {
        return Ok(());
    }
    // A branch running *inside* the opening has two hole faces. There
    // is no single direction away from the hole; centre it on the rib.
    let mut degree = BTreeMap::<_, usize>::new();
    for s in spans.iter() {
        *degree.entry(s.from).or_default() += 1;
        *degree.entry(s.to).or_default() += 1;
    }
    if degree.values().all(|&n| n == 2) {
        shift(spans, hole, settings, budget)?;
    }
    Ok(())
}

fn shift(
    spans: &mut [Span],
    hole: &[Point],
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let edges: Vec<_> = (0..hole.len()).map(|i| Edge::new(hole, i)).collect();
    let index = Index::new(&edges);
    let mut near = Vec::new();
    let mut moved = BTreeMap::new();
    // Chords can deviate 5 µm from the true arc. Allow one more for snapping.
    let r = f64::from(settings.minimum_line.0) / 2. + 6.;
    for span in spans.iter().filter(|s| s.width < settings.minimum_line) {
        for p in [span.from, span.to] {
            let v = V::from(p);
            near.clear();
            index.near(Bounds::edge(v, v).expanded(r), &edges, &mut near);
            budget.charge(near.len())?;
            let nearest = near
                .iter()
                .map(|&i| edges[i])
                .min_by(|a, b| a.distance2(v).total_cmp(&b.distance2(v)));
            if let Some(edge) = nearest
                && edge.distance2(v) < r * r
            {
                moved.insert(p, away(v, edge, r)?);
            }
        }
    }
    for span in spans {
        span.from = moved.get(&span.from).copied().unwrap_or(span.from);
        span.to = moved.get(&span.to).copied().unwrap_or(span.to);
    }
    Ok(())
}

fn away(v: V, edge: Edge, r: f64) -> Result<Point, WallError> {
    let foot = edge.a + edge.dir * (v - edge.a).dot(edge.dir).clamp(0., edge.len);
    let delta = v - foot;
    let p = foot + delta * (r / delta.norm2().sqrt().max(1.));
    Ok(Point {
        x: Microns(p.0.round().to_i32().ok_or(WallError::Limit)?),
        y: Microns(p.1.round().to_i32().ok_or(WallError::Limit)?),
    })
}
