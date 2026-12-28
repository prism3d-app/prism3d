//! Resolve material that cannot hold a pair of nominal lines.

mod clearance;

use std::collections::BTreeMap;

use super::{Budget, Detail, DetailChange, Extrusion, Path, Role, WallError, WallSettings};
use crate::{Microns, Point, Region, polygon};

pub(super) struct Candidate {
    island: usize,
    at: Point,
    stroke: Option<Extrusion>,
    widened: bool,
}

pub(super) fn candidate(
    feature: Region,
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<Candidate, WallError> {
    let at = feature.boundary[0];
    let (thickness, spine) = centre(&feature, settings.width, budget)?;
    let mut candidate = Candidate {
        island,
        at,
        stroke: None,
        widened: false,
    };
    if thickness < settings.minimum_feature {
        return Ok(candidate);
    }
    let width = thickness.max(settings.minimum_line);
    candidate.widened = width > thickness;
    let path = if let Some(hole) = feature.holes.first() {
        // Keep the inner face of an annular wall fixed. A widened bead
        // grows outwards rather than displacing material into the hole.
        let mut boundary = hole.clone();
        boundary.reverse();
        let void = Region {
            boundary,
            holes: vec![],
        };
        let mut outside = polygon::offset(&[void], Microns((width.0 + 1) / 2));
        let outline = outside.pop().ok_or(WallError::Limit)?;
        Path::Closed(outline.boundary)
    } else {
        Path::Open(centre_line(spine))
    };
    candidate.stroke = Some(Extrusion {
        role: Role::OuterWall,
        path,
        width,
    });
    Ok(candidate)
}

// At twice the resolution a width of W survives erosion by W-1 but not W.
// Keep the last non-empty inset: a constant-width rib contracts to a thin
// ribbon centred on the desired line, irrespective of its orientation.
fn centre(
    feature: &Region,
    width: Microns,
    budget: &mut Budget,
) -> Result<(Microns, Vec<Point>), WallError> {
    let twice = |ring: &Vec<Point>| {
        ring.iter()
            .map(|p| Point {
                x: Microns(2 * p.x.0),
                y: Microns(2 * p.y.0),
            })
            .collect()
    };
    let doubled = Region {
        boundary: twice(&feature.boundary),
        holes: feature.holes.iter().map(twice).collect(),
    };
    let mut low = 0;
    let mut high = 2 * width.0;
    let mut spine = doubled.boundary.clone();
    while low + 1 < high {
        let distance = (low + high) / 2;
        let input = std::slice::from_ref(&doubled);
        budget.work(input)?;
        let mut inside = polygon::offset(input, Microns(-distance));
        if let Some(part) = inside.pop() {
            low = distance;
            spine = part.boundary;
        } else {
            high = distance;
        }
    }
    Ok((Microns(high), spine))
}

fn centre_line(mut spine: Vec<Point>) -> Vec<Point> {
    // Trace one side of the final one-micron ribbon between its short end
    // caps. Joining only the two tips would bridge empty space on bent ribs.
    let n = spine.len();
    let length = |i: usize| {
        let (a, b) = (spine[i], spine[(i + 1) % n]);
        i64::from(a.x.0 - b.x.0).pow(2) + i64::from(a.y.0 - b.y.0).pow(2)
    };
    let start = (0..n).min_by_key(|&i| length(i)).expect("non-empty inset");
    let end = (2..n - 1)
        .min_by_key(|&i| length((start + i) % n))
        .unwrap_or(2);
    spine.rotate_left((start + 1) % n);
    spine.truncate(end);
    let mut line = spine
        .into_iter()
        .map(|p| Point {
            x: Microns((p.x.0 + 1).div_euclid(2)),
            y: Microns((p.y.0 + 1).div_euclid(2)),
        })
        .collect::<Vec<_>>();
    line.dedup();
    if let &[p] = line.as_slice() {
        line.push(Point {
            x: Microns(p.x.0 + 1),
            y: p.y,
        });
    }
    line
}

#[derive(Default)]
pub(super) struct Details {
    changes: Vec<Detail>,
    previous: BTreeMap<Point, usize>,
}

impl Details {
    pub(super) fn resolve(
        &mut self,
        layer: usize,
        mut candidates: Vec<Candidate>,
        islands: &[Region],
        walls: &mut Vec<Extrusion>,
        budget: &mut Budget,
    ) -> Result<(), WallError> {
        candidates.sort_unstable_by_key(|c| (c.widened, c.at));
        let mut current = BTreeMap::new();
        let first = walls.len();
        for candidate in candidates {
            let Some(stroke) = candidate.stroke else {
                self.record(
                    layer,
                    candidate.at,
                    DetailChange::BelowMinimum,
                    &mut current,
                )?;
                continue;
            };
            if candidate.widened
                && !clearance::fits(&stroke, candidate.island, islands, &walls[first..], budget)?
            {
                self.record(
                    layer,
                    candidate.at,
                    DetailChange::InsufficientClearance,
                    &mut current,
                )?;
                continue;
            }
            if candidate.widened {
                self.record(layer, candidate.at, DetailChange::Widened, &mut current)?;
            }
            walls.push(stroke);
        }
        self.previous = current;
        Ok(())
    }

    fn record(
        &mut self,
        layer: usize,
        at: Point,
        change: DetailChange,
        current: &mut BTreeMap<Point, usize>,
    ) -> Result<(), WallError> {
        let index = if let Some(i) = self
            .previous
            .remove(&at)
            .filter(|&i| self.changes[i].change == change)
        {
            self.changes[i].last_layer = layer;
            i
        } else {
            if self.changes.len() >= 300_000 {
                return Err(WallError::Limit);
            }
            self.changes.push(Detail {
                change,
                at,
                first_layer: layer,
                last_layer: layer,
            });
            self.changes.len() - 1
        };
        current.insert(at, index);
        Ok(())
    }

    pub(super) fn finish(self) -> Vec<Detail> {
        self.changes
    }
}
