//! Median-split bounding boxes, independent of line length or grid pitch.

use super::{Edge, V};

#[derive(Clone, Copy, Debug)]
pub(super) struct Bounds(V, V);

impl Bounds {
    fn distance2(self, p: V) -> f64 {
        (p.0 - p.0.clamp(self.0.0, self.1.0)).powi(2)
            + (p.1 - p.1.clamp(self.0.1, self.1.1)).powi(2)
    }
    pub(super) fn edge(a: V, b: V) -> Self {
        Self(V(a.0.min(b.0), a.1.min(b.1)), V(a.0.max(b.0), a.1.max(b.1)))
    }
    pub(super) fn expanded(self, r: f64) -> Self {
        Self(self.0 - V(r, r), self.1 + V(r, r))
    }
    pub(super) fn overlaps(self, b: Self) -> bool {
        self.0.0 <= b.1.0 && b.0.0 <= self.1.0 && self.0.1 <= b.1.1 && b.0.1 <= self.1.1
    }
    fn union(self, b: Self) -> Self {
        Self(Self::edge(self.0, b.0).0, Self::edge(self.1, b.1).1)
    }
}

struct Node {
    bounds: Bounds,
    end: usize,
    leaf: std::ops::Range<usize>,
}
pub(super) struct Index {
    nodes: Vec<Node>,
    ids: Vec<usize>,
}

impl Index {
    // Discard an entire subtree if no site can reach the arc. A site
    // inside every candidate disc invalidates the whole arc immediately.
    pub(super) fn possible(
        &self,
        arc: &super::Arc,
        edges: &[Edge],
        out: &mut Vec<usize>,
        work: &mut usize,
    ) -> bool {
        let (p, inner, outer) = arc.envelope();
        let mut blocks = |&j: &usize| {
            let e = edges[j];
            if arc.incident(e) || e.bounds.distance2(p) > outer {
                return false;
            }
            *work += 1;
            let dist = e.distance2(p);
            if dist <= outer {
                out.push(j);
            }
            dist < inner
        };
        let mut i = 0;
        while i < self.nodes.len() {
            let n = &self.nodes[i];
            if n.bounds.distance2(p) > outer {
                i = n.end;
                continue;
            }
            if self.ids[n.leaf.clone()].iter().any(&mut blocks) {
                return false;
            }
            i += 1;
        }
        true
    }
    pub(super) fn new(edges: &[Edge]) -> Self {
        let mut index = Self {
            nodes: vec![],
            ids: (0..edges.len()).collect(),
        };
        index.add(edges, 0, edges.len());
        index
    }
    fn add(&mut self, edges: &[Edge], start: usize, end: usize) {
        let ids = &mut self.ids[start..end];
        let bounds = ids
            .iter()
            .map(|&i| edges[i].bounds)
            .reduce(Bounds::union)
            .expect("nonempty spatial partition");
        let node = self.nodes.len();
        self.nodes.push(Node {
            bounds,
            end: node + 1,
            leaf: start..end,
        });
        if ids.len() <= 8 {
            return;
        }
        let axis = bounds.1 - bounds.0;
        let coord = |&i: &usize| {
            let p = edges[i].a + edges[i].b;
            if axis.0 > axis.1 { p.0 } else { p.1 }
        };
        let mid = ids.len() / 2;
        ids.select_nth_unstable_by(mid, |a, b| coord(a).total_cmp(&coord(b)).then(a.cmp(b)));
        self.nodes[node].leaf = 0..0;
        self.add(edges, start, start + mid);
        self.add(edges, start + mid, end);
        self.nodes[node].end = self.nodes.len();
    }
    pub(super) fn near(&self, bounds: Bounds, edges: &[Edge], out: &mut Vec<usize>) {
        let mut i = 0;
        while i < self.nodes.len() {
            let n = &self.nodes[i];
            if n.bounds.overlaps(bounds) {
                out.extend(
                    self.ids[n.leaf.clone()]
                        .iter()
                        .copied()
                        .filter(|&j| edges[j].bounds.overlaps(bounds)),
                );
                i += 1;
            } else {
                i = n.end;
            }
        }
    }
}
