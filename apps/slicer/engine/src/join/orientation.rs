//! Recover simple closed loops whose adjacent faces disagree on winding.

use std::collections::BTreeMap;

use super::Edges;
use crate::cut::Segment;
use crate::{Limit, Point, SectionError, SectionWarning};

// Each ambiguous ring may need a nesting query across the whole section.
// Bound that fallback separately from normal directed matching.
const MAX_RECOVERIES: usize = 128;

pub(super) fn conflict(edges: &Edges) -> Option<Point> {
    edges
        .iter()
        .find_map(|(&p, j)| (j.incoming + j.outgoing.len() == 2 && j.incoming != 1).then_some(p))
}

type Incidence = BTreeMap<Point, Vec<usize>>;

pub(super) fn recover(
    segments: &mut [Segment],
    layer: usize,
    first: Point,
    warnings: &mut Vec<SectionWarning>,
) -> Result<(), SectionError> {
    let mut at = Incidence::new();
    for (index, edge) in segments.iter().enumerate() {
        at.entry(edge.from).or_default().push(index);
        at.entry(edge.to).or_default().push(index);
    }
    // Revisit only circuits with two starts or two ends at one point. Leave
    // correctly oriented overlapping shells and unrelated cracks untouched.
    for (&point, incident) in at.range(first..) {
        let &[a, b] = incident.as_slice() else {
            continue;
        };
        if (segments[a].from == point) != (segments[b].from == point) {
            continue;
        }
        if warnings.len() == MAX_RECOVERIES {
            return Err(Limit::Section.into());
        }
        let ring = circuit(segments, &at, point, layer)?;
        orient(segments, &ring, point);
        warnings.push(SectionWarning::InconsistentWinding(point));
    }
    Ok(())
}

// A degree-two chain either closes or reaches a branch/opening. Don't
// guess a pairing at an ambiguous junction.
fn circuit(
    segments: &[Segment],
    at: &Incidence,
    start: Point,
    layer: usize,
) -> Result<Vec<(usize, bool)>, SectionError> {
    let mut ring = Vec::new();
    let mut point = start;
    loop {
        let &[a, b] = at[&point].as_slice() else {
            return Err(SectionError::Open { layer, point });
        };
        let next = if ring.last().is_some_and(|&(id, _)| id == a) {
            b
        } else {
            a
        };
        let edge = segments[next];
        let forward = point == edge.from;
        ring.push((next, forward));
        point = if forward { edge.to } else { edge.from };
        if point == start {
            return Ok(ring);
        }
    }
}

fn orient(segments: &mut [Segment], ring: &[(usize, bool)], point: Point) {
    // Preserve a majority of consistent faces, including a solid nested
    // inside another solid. If neither direction wins, infer holes by nesting.
    let votes = ring.iter().filter(|(_, forward)| *forward).count();
    let reverse = match (votes * 2).cmp(&ring.len()) {
        std::cmp::Ordering::Less => true,
        std::cmp::Ordering::Greater => false,
        std::cmp::Ordering::Equal => {
            let nested = segments.iter().filter(|edge| crosses(edge, point)).count()
                - ring
                    .iter()
                    .filter(|(index, _)| crosses(&segments[*index], point))
                    .count();
            let area: i128 = ring
                .iter()
                .map(|&(index, forward)| {
                    let edge = segments[index];
                    let (a, b) = (edge.from, edge.to);
                    let cross = i128::from(a.x.0) * i128::from(b.y.0)
                        - i128::from(b.x.0) * i128::from(a.y.0);
                    if forward { cross } else { -cross }
                })
                .sum();
            (area < 0) != (nested % 2 == 1)
        }
    };
    for &(index, forward) in ring {
        if forward == reverse {
            let edge = &mut segments[index];
            std::mem::swap(&mut edge.from, &mut edge.to);
        }
    }
}

fn crosses(edge: &Segment, point: Point) -> bool {
    let (a, b) = (edge.from, edge.to);
    if (a.y > point.y) == (b.y > point.y) {
        return false;
    }
    let x = i64::from(b.x.0 - a.x.0) * i64::from(point.y.0 - a.y.0);
    let y = i64::from(b.y.0 - a.y.0) * i64::from(point.x.0 - a.x.0);
    (x > y) == (b.y > a.y)
}
