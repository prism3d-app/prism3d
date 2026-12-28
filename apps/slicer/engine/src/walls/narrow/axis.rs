//! A bounded medial diagram of directed polygon edges. Geometry left of
//! each edge is solid. A vertex owns a cell only at a reflex corner.

mod curve;
mod index;
mod mask;
mod mitre;
mod opening;
mod simplify;
mod snap;
#[cfg(test)]
mod tests;
pub(super) use mitre::mitres;
pub(super) use snap::{Span, spans};

use super::super::MAX_WORK;
use super::{Budget, WallError};
use crate::{Point, Region};
use curve::Arc;
use index::{Bounds, Index};
use std::ops::{Add, Mul, Sub};

// Dense local neighbourhoods benefit from a second search over candidate
// discs. Sparse ones are cheaper to test directly.
const DIRECT: usize = 32;
const MAX_CHORDS: usize = 262_144;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct V(pub(super) f64, pub(super) f64);

impl From<Point> for V {
    fn from(p: Point) -> Self {
        Self(p.x.0.into(), p.y.0.into())
    }
}

impl Add for V {
    type Output = Self;
    fn add(self, other: Self) -> Self {
        Self(self.0 + other.0, self.1 + other.1)
    }
}
impl Sub for V {
    type Output = Self;
    fn sub(self, other: Self) -> Self {
        Self(self.0 - other.0, self.1 - other.1)
    }
}
impl Mul<f64> for V {
    type Output = Self;
    fn mul(self, k: f64) -> Self {
        Self(self.0 * k, self.1 * k)
    }
}
impl V {
    fn dot(self, b: Self) -> f64 {
        self.0 * b.0 + self.1 * b.1
    }
    fn norm2(self) -> f64 {
        self.dot(self)
    }
    fn left(self) -> Self {
        Self(-self.1, self.0)
    }
}

#[derive(Clone, Copy, Debug)]
struct Edge {
    a: V,
    b: V,
    dir: V,
    len: f64,
    prev: V,
    flank: [V; 2],
    reflex: bool,
    bounds: Bounds,
}

impl Edge {
    fn new(ring: &[Point], i: usize) -> Self {
        let n = ring.len();
        let (prev, a, b) = (ring[(i + n - 1) % n], ring[i], ring[(i + 1) % n]);
        let flank = [V::from(ring[(i + n - 2) % n]), V::from(ring[(i + 2) % n])];
        let incoming = V::from(a) - V::from(prev);
        let (a, b) = (V::from(a), V::from(b));
        let len = (b - a).norm2().sqrt();
        // With the workspace coordinate limit these integer differences
        // and both products of the orientation test are exact in binary64.
        Self {
            a,
            b,
            dir: (b - a) * (1. / len),
            len,
            prev: incoming,
            flank,
            reflex: incoming.left().dot(b - a) < 0.,
            bounds: Bounds::edge(a, b),
        }
    }
    fn distance2(self, p: V) -> f64 {
        let v = p - self.a;
        (v - self.dir * v.dot(self.dir).clamp(0., self.len)).norm2()
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Chord {
    pub a: V,
    pub b: V,
    pub start: f64,
    pub end: f64,
    pub opposing_lines: bool,
    pub tip: bool,
}

fn edges(s: &Region) -> Vec<Edge> {
    let mut edges = vec![];
    for ring in s.rings() {
        let mut ring = ring.clone();
        ring.dedup();
        if ring.first() == ring.last() {
            ring.pop();
        }
        if ring.len() < 3 {
            continue;
        }
        let n = ring.len();
        for i in 0..n {
            edges.push(Edge::new(&ring, i));
        }
    }
    edges
}

#[derive(Default)]
struct Diagram {
    local: Vec<usize>,
    cuts: Vec<f64>,
    spans: Vec<Chord>,
}

impl Diagram {
    // Classify before clipping. A wide-shell cut must not decide
    // whether a corner is a point or part of a flat end cap.
    fn into_branches(mut self, minimum: f64) -> Vec<Chord> {
        let continues = self
            .spans
            .iter()
            .any(|c| !c.tip && c.start.max(c.end) >= minimum);
        self.spans
            .retain(|c| !c.tip || c.projects(minimum, continues));
        self.spans
    }

    fn trace(
        &mut self,
        mut arc: Arc,
        index: &Index,
        edges: &[Edge],
        near: &[usize],
        work: &mut usize,
    ) {
        if near.len() <= DIRECT {
            arc.trace(edges, near, &mut self.cuts, &mut self.spans, work);
            return;
        }
        self.local.clear();
        if arc.viable()
            && arc.prune(edges, near, work)
            && index.possible(&arc, edges, &mut self.local, work)
        {
            arc.trace(edges, &self.local, &mut self.cuts, &mut self.spans, work);
        }
    }
}

// Shrink the search radius on densely sampled contours. If an empty
// disc touches a at q with inward unit normal n, every vertex p satisfies
// 2r (p-q)·n ≤ |p-q|². The left projection is constant along the edge;
// the right is maximal at an endpoint. At a reflex vertex use the lesser
// projection on the two limiting normals of the vertex's angular sector.
fn reach(a: Edge, edges: &[Edge], near: &[usize], limit: f64) -> (f64, f64) {
    if near.len() <= DIRECT {
        return (limit, limit);
    }
    let mut line = limit;
    let mut point = limit;
    let prev = a.prev.left() * (1. / a.prev.norm2().sqrt());
    for &i in near {
        let p = edges[i].a;
        let v = p - a.a;
        let h = v.dot(a.dir.left());
        if h <= 0. {
            continue;
        }
        line = line.min(v.norm2().max((p - a.b).norm2()) / (2. * h));
        let min = h.min(v.dot(prev));
        if min > 0. {
            point = point.min(v.norm2() / (2. * min));
        }
    }
    (line.ceil().min(limit), point.ceil().min(limit))
}

fn bisectors(
    a: Edge,
    b: Edge,
    first: bool,
    (limit, corner): (f64, f64),
) -> impl Iterator<Item = Arc> {
    [
        if first { Arc::lines(a, b, limit) } else { None },
        if b.reflex {
            Arc::parabola(a, b, limit)
        } else {
            None
        },
        if first && a.reflex && b.reflex {
            Arc::points(a, b, corner)
        } else {
            None
        },
    ]
    .into_iter()
    .flatten()
}

pub(super) fn diagram(
    s: &Region,
    limit: f64,
    minimum: f64,
    budget: &mut Budget,
) -> Result<Vec<Chord>, WallError> {
    let mut work = budget.work;
    let edges = simplify::simplified(s, &mut work).ok_or(WallError::ComplexLayer(budget.layer))?;
    if edges.is_empty() {
        return Ok(vec![]);
    }
    let index = Index::new(&edges);
    let mut near = vec![];
    let mut diagram = Diagram::default();
    for (i, &a) in edges.iter().enumerate() {
        near.clear();
        // All contacts of a disc of radius ≤ limit lie within one
        // diameter of its contact on this edge, including endpoint sites.
        index.near(a.bounds.expanded(2. * limit), &edges, &mut near);
        work += near.len();
        let radius = reach(a, &edges, &near, limit);
        let search = a
            .bounds
            .expanded(2. * radius.0.max(if a.reflex { radius.1 } else { 0. }));
        near.retain(|&j| search.overlaps(edges[j].bounds));
        for &j in near.iter().filter(|&&j| j != i) {
            for arc in bisectors(a, edges[j], j > i, radius) {
                diagram.trace(arc, &index, &edges, &near, &mut work);
            }
            if work > MAX_WORK || diagram.spans.len() > MAX_CHORDS {
                return Err(WallError::ComplexLayer(budget.layer));
            }
        }
    }
    budget.charge(work - budget.work)?;
    Ok(diagram.into_branches(minimum))
}

impl Chord {
    // Leave short bisectors to the end cap: a separate stroke must
    // reach past the shared end disc with half a radius for the turn.
    // A faceted curve can switch contact pairs before its first
    // printable disc. Preserve that terminal direction until connected.
    fn projects(self, minimum: f64, continues: bool) -> bool {
        let radius = self.start.max(self.end);
        let length = (self.b - self.a).norm2().sqrt();
        if radius < minimum {
            return continues && length > minimum && length > 2. * radius;
        }
        length * (radius - minimum) >= 1.5 * radius * radius
    }
}
