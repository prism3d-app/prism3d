//! Resolve material that cannot hold the requested walls and printable fill.

mod axis;
mod clearance;
mod ribbon;
#[cfg(test)]
mod tests;
mod trace;

pub(super) use clearance::Work;
pub(super) use ribbon::compact;

use std::collections::BTreeMap;
use std::ops::ControlFlow;

use super::{Budget, Detail, DetailChange, Extrusion, Path, Role, WallError, WallSettings};
use crate::{Microns, Point, Progress, Region, polygon};

// Leave two grid steps for rounding on either side of a curved join.
const HOLE_CLEARANCE: Microns = Microns(2);

pub(super) struct Candidate {
    island: usize,
    connection: Point,
    feature: Point,
    at: Point,
    stroke: Option<Extrusion>,
    change: Option<DetailChange>,
    continues: bool,
}

impl Candidate {
    fn omit(island: usize, at: Point, change: DetailChange) -> Self {
        Self {
            island,
            connection: at,
            feature: at,
            at,
            stroke: None,
            change: Some(change),
            continues: false,
        }
    }

    fn line(
        island: usize,
        at: Point,
        path: Path,
        thickness: Microns,
        settings: WallSettings,
    ) -> Self {
        if thickness < settings.minimum_feature {
            return Self::omit(island, at, DetailChange::BelowMinimum);
        }
        let width = thickness.clamp(settings.minimum_line, settings.maximum_line());
        Self {
            island,
            connection: at,
            feature: at,
            at,
            stroke: Some(Extrusion::uniform(Role::OuterWall, path, width)),
            change: match width.cmp(&thickness) {
                std::cmp::Ordering::Less => Some(DetailChange::Incomplete),
                std::cmp::Ordering::Greater => Some(DetailChange::Widened),
                std::cmp::Ordering::Equal => None,
            },
            continues: false,
        }
    }
}

pub(super) fn candidates(
    feature: Region,
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let at = feature.boundary[0];
    if ribbon::tube(&feature, island, settings, budget, out)? {
        return Ok(());
    }
    if ribbon::needs_local_widths(&feature, settings) {
        return branches(&feature, &[], island, settings, budget, out);
    }
    let (thickness, spine) = inset(&feature, settings.opening(), budget)?;
    if thickness < settings.minimum_feature {
        out.push(Candidate::omit(island, at, DetailChange::BelowMinimum));
        return Ok(());
    }
    let regular = uniform(&feature, &spine, thickness, settings);
    if settings.lines(thickness) > 1 && regular {
        let centre = ribbon::centre(&feature, &spine);
        if ribbon::passes(&feature, (thickness, centre), island, settings, budget, out)? {
            return Ok(());
        }
    }
    if let Some(path) = simple(&feature, &spine, thickness, settings, regular) {
        out.push(Candidate::line(island, at, path, thickness, settings));
        return Ok(());
    }
    branches(&feature, &[], island, settings, budget, out)
}

pub(super) fn branches(
    feature: &Region,
    wide: &[Region],
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let start = out.len();
    trace::network(feature, wide, island, settings, budget, out)?;
    for candidate in &mut out[start..] {
        if wide.is_empty() {
            candidate.connection = feature.boundary[0];
        }
        candidate.feature = if wide.is_empty() {
            feature.boundary[0]
        } else if candidate.change == Some(DetailChange::Widened) {
            // Keep the note on the original shoulder rather than on the
            // intersection of a centre line and the opened body.
            budget.work(std::slice::from_ref(feature))?;
            feature
                .rings()
                .flatten()
                .copied()
                .min_by_key(|p| {
                    let dx = i64::from(p.x.0 - candidate.at.x.0);
                    let dy = i64::from(p.y.0 - candidate.at.y.0);
                    (dx * dx + dy * dy, *p)
                })
                .unwrap_or(candidate.at)
        } else {
            candidate.at
        };
    }
    Ok(())
}

// When the last inset hasn't collapsed to a point, re-expanding it
// must recover the original shape, including its holes.
fn uniform(feature: &Region, spine: &[Region], thickness: Microns, settings: WallSettings) -> bool {
    if compact(feature, thickness, settings) {
        return true;
    }
    let restored = polygon::offset(spine, Microns(thickness.0 - 1));
    let [restored] = restored.as_slice() else {
        return false;
    };
    if restored.holes.len() != feature.holes.len() {
        return false;
    }
    let target = trace::area(feature) * 4.0;
    (trace::area(restored) - target).abs() <= target * 0.01
}

fn simple(
    feature: &Region,
    spine: &[Region],
    thickness: Microns,
    settings: WallSettings,
    regular: bool,
) -> Option<Path> {
    if settings.lines(thickness) > 1 {
        return None;
    }
    let width = thickness.max(settings.minimum_line);
    match feature.holes.as_slice() {
        [] if feature.boundary.len() <= 6 && regular => {
            let [ridge] = spine else { return None };
            Some(Path::Open(centre_line(ridge.boundary.clone())))
        }
        [hole] if width > thickness || regular => annular(hole, thickness, feature, width),
        _ => None,
    }
}

fn annular(hole: &[Point], thickness: Microns, feature: &Region, width: Microns) -> Option<Path> {
    // Measure with the unmodified width so that a widened ring cannot
    // mask a missing spoke or protruding rib in the original polygon.
    let mut boundary = hole.to_vec();
    boundary.reverse();
    let void = Region {
        boundary,
        holes: vec![],
    };
    let outside = polygon::offset(&[void], Microns((width.0 + 1) / 2 + HOLE_CLEARANCE.0));
    let [outline] = outside.as_slice() else {
        return None;
    };
    let path = Path::Closed(outline.boundary.clone());
    let covered = trace::length(&path) * f64::from(thickness.0);
    (covered >= 0.95 * trace::area(feature)).then_some(path)
}

// At twice the resolution a width of W survives erosion by W-1 but not W.
fn inset(
    feature: &Region,
    width: Microns,
    budget: &mut Budget,
) -> Result<(Microns, Vec<Region>), WallError> {
    let doubled = feature.doubled();
    let mut low = 0;
    let mut high = 2 * width.0 + 1;
    let mut spine = Vec::new();
    while low + 1 < high {
        let distance = (low + high) / 2;
        let input = std::slice::from_ref(&doubled);
        budget.work(input)?;
        let inside = polygon::offset(input, Microns(-distance));
        if !inside.is_empty() {
            low = distance;
            spine = inside;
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

pub(super) struct Details {
    changes: Vec<Detail>,
    previous: Reports,
    drift: Microns,
}

type Reports = BTreeMap<(DetailChange, Point), usize>;

// Bound the storage of one-off changes even on highly textured parts.
const MAX_DETAILS: usize = 300_000;

impl Details {
    pub(super) fn repeat(&mut self, layer: usize, budget: &mut Budget) -> Result<(), WallError> {
        budget.charge(self.previous.len())?;
        for &index in self.previous.values() {
            self.changes[index].last_layer = layer;
        }
        Ok(())
    }

    pub(super) fn new(drift: Microns) -> Self {
        Self {
            changes: Vec::new(),
            previous: BTreeMap::new(),
            drift,
        }
    }

    pub(super) async fn resolve(
        &mut self,
        candidates: Vec<Candidate>,
        islands: &[Region],
        walls: &mut Vec<Extrusion>,
        work: &mut Work<'_, impl AsyncFnMut(Progress) -> ControlFlow<()>>,
    ) -> Result<(), WallError> {
        let mut order: Vec<_> = candidates.iter().enumerate().collect();
        order.sort_by_key(|(_, c)| (c.change == Some(DetailChange::Widened), c.at));
        let mut accepted = vec![false; candidates.len()];
        let mut current = BTreeMap::new();
        let mut clearance = clearance::Clearance::new(islands);
        for (index, candidate) in order {
            work.charge(1).await?;
            let Some(stroke) = &candidate.stroke else {
                self.record(
                    work.budget,
                    candidate.at,
                    candidate.change.expect("omitted detail has a reason"),
                    &mut current,
                )?;
                continue;
            };
            if candidate.change == Some(DetailChange::Widened)
                && !clearance
                    .fits(stroke, candidate.island, candidate.connection, work)
                    .await?
            {
                self.record(
                    work.budget,
                    candidate.at,
                    DetailChange::InsufficientClearance,
                    &mut current,
                )?;
                continue;
            }
            if let Some(change) = candidate.change {
                self.record(work.budget, candidate.feature, change, &mut current)?;
            }
            work.budget.retain_paths(1, stroke.path.points().len())?;
            clearance.keep(candidate.connection, stroke);
            accepted[index] = true;
        }
        work.charge(0).await?;
        trace::emit(candidates, accepted, walls);
        self.previous = current;
        Ok(())
    }

    fn record(
        &mut self,
        budget: &mut Budget,
        at: Point,
        change: DetailChange,
        current: &mut Reports,
    ) -> Result<(), WallError> {
        if current.contains_key(&(change, at)) {
            return Ok(());
        }
        let layer = budget.layer;
        let index = if let Some(i) = self.continuation(at, change, budget)? {
            self.changes[i].last_layer = layer;
            i
        } else {
            if self.changes.len() >= MAX_DETAILS {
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
        current.insert((change, at), index);
        Ok(())
    }

    // Match the closest prior location within one minimum feature size.
    // Removing it makes the association one-to-one when nearby ribs split.
    fn continuation(
        &mut self,
        at: Point,
        change: DetailChange,
        budget: &mut Budget,
    ) -> Result<Option<usize>, WallError> {
        if let Some(index) = self.previous.remove(&(change, at)) {
            return Ok(Some(index));
        }
        let drift = self.drift.0;
        let low = Point {
            x: Microns(at.x.0 - drift),
            y: Microns(i32::MIN),
        };
        let high = Point {
            x: Microns(at.x.0 + drift),
            y: Microns(i32::MAX),
        };
        let distance =
            |p: Point| i64::from(p.x.0 - at.x.0).pow(2) + i64::from(p.y.0 - at.y.0).pow(2);
        let mut nearest = None;
        for (&(_, p), _) in self.previous.range((change, low)..=(change, high)) {
            budget.charge(1)?;
            let d = distance(p);
            if d <= i64::from(drift).pow(2) && nearest.is_none_or(|best| (d, p) < best) {
                nearest = Some((d, p));
            }
        }
        Ok(nearest.and_then(|(_, p)| self.previous.remove(&(change, p))))
    }

    pub(super) fn finish(self) -> Vec<Detail> {
        self.changes
    }
}
