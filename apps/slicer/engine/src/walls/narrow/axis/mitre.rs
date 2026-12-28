//! A medial turn around a reflex site is a pair of parabolas. Offsetting
//! their smoothed normals rounds even a square *outside* corner. Recover
//! the intersection of the two source insets for each affected lane.

use super::super::{Candidate, Extrusion, Microns, Path, Role, WallSettings};
use super::{Bounds, Budget, Edge, Index, Point, Region, V, WallError, edges};
use num_traits::ToPrimitive;

struct Corner {
    tip: V,
    normals: [V; 2],
    bisector: V,
}

impl Corner {
    fn new(edge: Edge, minimum: f64) -> Option<Self> {
        let length = edge.prev.norm2().sqrt();
        if edge.reflex || length.min(edge.len) < minimum {
            return None;
        }
        let a = edge.prev.left() * (1. / length);
        let b = edge.dir.left();
        let dot = a.dot(b);
        // Neither smooth changes of direction nor acute points beyond
        // the 45-degree mitre limit belong to this construction.
        if dot.abs() > std::f64::consts::FRAC_1_SQRT_2 {
            return None;
        }
        Some(Self {
            tip: edge.a,
            normals: [a, b],
            bisector: (a + b) * (1. / (1. + dot)),
        })
    }

    fn depth(&self, p: V) -> f64 {
        let d = p - self.tip;
        d.dot(self.normals[0]).min(d.dot(self.normals[1]))
    }
}

struct Contour {
    edges: Vec<Edge>,
    index: Index,
    near: Vec<usize>,
}

impl Contour {
    fn fits(&mut self, from: V, p: V, r: f64, budget: &mut Budget) -> Result<bool, WallError> {
        self.near.clear();
        self.index.near(
            Bounds::edge(from, p).expanded(r),
            &self.edges,
            &mut self.near,
        );
        budget.charge(self.near.len())?;
        Ok(self.near.iter().all(|&i| {
            let edge = self.edges[i];
            edge.distance2(p) >= (r - 1.).max(0.).powi(2) && super::simplify::clear(from, p, edge)
        }))
    }
}

fn centre(p: V) -> Result<Point, WallError> {
    Ok(Point {
        x: Microns(p.0.round().to_i32().ok_or(WallError::Limit)?),
        y: Microns(p.1.round().to_i32().ok_or(WallError::Limit)?),
    })
}

fn adjust(
    wall: &mut Extrusion,
    corner: &Corner,
    index: usize,
    depth: f64,
    contour: &mut Contour,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let closed = matches!(wall.path, Path::Closed(_));
    let (Path::Open(points) | Path::Closed(points)) = &mut wall.path;
    let n = points.len();
    let destination = corner.tip + corner.bisector * depth;
    let radius = f64::from(wall.widths[index.min(wall.widths.len() - 1)].0) / 2.;
    let from = V::from(points[index]);
    let shift = corner.depth(from) - depth;
    if shift <= 4.
        || (from - destination).norm2() > (radius * 4.).powi(2)
        || !contour.fits(from, destination, radius, budget)?
    {
        return Ok(());
    }
    points[index] = centre(destination)?;
    // Translate the rest of the bend along the same bisector. This
    // preserves ordering along each arm and leaves straights alone.
    for step in [1, n - 1] {
        let mut i = index;
        let mut previous = shift;
        for _ in 1..n {
            let j = (i + step) % n;
            if !closed && i.abs_diff(j) != 1 {
                break;
            }
            budget.charge(1)?;
            let p = V::from(points[j]);
            let shift = corner.depth(p) - depth;
            // Stop at the next turn, allowing the chord error of 5 µm.
            if shift <= 4.
                || shift > previous + 5.
                || (p - destination).norm2() > (depth + 6. * radius).powi(2)
            {
                break;
            }
            let target = p - corner.bisector * shift;
            if !contour.fits(p, target, radius, budget)? {
                break;
            }
            let q = centre(target)?;
            if points[i] == q {
                break;
            }
            points[j] = q;
            i = j;
            previous = shift;
        }
    }
    Ok(())
}

fn closest(parts: &[Candidate], corner: &Corner, reach: f64) -> Option<(usize, usize)> {
    let mut best = None;
    let mut limit = reach * reach;
    for (i, part) in parts.iter().enumerate() {
        let Some(w) = &part.stroke else { continue };
        if w.role != Role::OuterWall || part.change.is_some() {
            continue;
        }
        for (j, &point) in w.path.points().iter().enumerate() {
            let d = (V::from(point) - corner.tip).norm2();
            if d < limit {
                limit = d;
                best = Some((i, j));
            }
        }
    }
    best
}

pub(in crate::walls::narrow) fn mitres(
    feature: &Region,
    parts: &mut [Candidate],
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let edges = edges(feature);
    let corners: Vec<_> = edges
        .iter()
        .filter_map(|&e| Corner::new(e, f64::from(settings.minimum_line.0) / 2.))
        .collect();
    if corners.is_empty() {
        return Ok(());
    }
    let mut contour = Contour {
        index: Index::new(&edges),
        edges,
        near: vec![],
    };
    let cost = parts
        .iter()
        .filter_map(|c| c.stroke.as_ref())
        .map(|w| w.path.points().len())
        .sum::<usize>();
    for corner in corners {
        budget.charge(cost + parts.len())?;
        let Some((i, j)) = closest(parts, &corner, f64::from(settings.opening().0) * 1.5) else {
            continue;
        };
        // Parallel lanes are emitted together, outside to outside, with
        // matching indices. Carry the cumulative inset to the inner lanes.
        let mut depth = 0.;
        for wall in lanes(parts, i) {
            let width = f64::from(wall.widths[j.min(wall.widths.len() - 1)].0);
            adjust(wall, &corner, j, depth + width / 2., &mut contour, budget)?;
            depth += width;
        }
    }
    Ok(())
}

// An inner lane can be on only one side of its outer lane. Runs
// containing just one or two outer lines have no inner neighbours.
fn lanes(parts: &mut [Candidate], i: usize) -> impl Iterator<Item = &mut Extrusion> {
    let (before, rest) = parts.split_at_mut(i);
    let (outer, after) = rest.split_at_mut(1);
    let inner = |part: &&mut Candidate| {
        part.stroke
            .as_ref()
            .is_some_and(|w| w.role == Role::InnerWall)
    };
    outer
        .iter_mut()
        .chain(before.iter_mut().rev().take_while(inner))
        .chain(after.iter_mut().take_while(inner))
        .filter_map(|part| part.stroke.as_mut())
}
