//! Clip the source medial diagram to the unfilled part of the layer.
//! Cutting the polygon first would add artificial faces to the diagram:
//! every shoulder of a rib would look like a taper to zero thickness.

use super::{Bounds, Budget, Chord, Edge, Index, Region, V, WallError, edges};

fn intersection(a: V, b: V, edge: Edge) -> Option<f64> {
    let v = b - a;
    let u = edge.b - edge.a;
    let diff = edge.a - a;
    let den = v.left().dot(u);
    if den == 0. {
        return None;
    }
    let t = diff.left().dot(u) / den;
    let s = diff.left().dot(v) / den;
    (t > 0. && t < 1. && (0.0..=1.0).contains(&s)).then_some(t)
}

struct Mask {
    edges: Vec<Edge>,
    index: Index,
    near: Vec<usize>,
}

impl Mask {
    fn contains(&mut self, p: V, budget: &mut Budget) -> Result<bool, WallError> {
        self.near.clear();
        self.index.near(
            Bounds::edge(p, V(f64::MAX, p.1)),
            &self.edges,
            &mut self.near,
        );
        budget.charge(self.near.len())?;
        let mut inside = false;
        for &i in &self.near {
            let Edge { a, b, .. } = self.edges[i];
            if (a.1 > p.1) != (b.1 > p.1) {
                inside ^= ((b - a).left().dot(p - a) > 0.) == (b.1 > a.1);
            }
        }
        Ok(inside)
    }
}

pub(super) fn unfilled(
    chords: Vec<Chord>,
    wide: &[Region],
    budget: &mut Budget,
) -> Result<Vec<Chord>, WallError> {
    if wide.is_empty() {
        return Ok(chords);
    }
    let edges: Vec<_> = wide.iter().flat_map(edges).collect();
    let mut mask = Mask {
        index: Index::new(&edges),
        edges,
        near: vec![],
    };
    let mut result = Vec::new();
    let mut cuts = Vec::new();
    for c in chords {
        cuts.clear();
        cuts.extend([0., 1.]);
        mask.near.clear();
        mask.index
            .near(Bounds::edge(c.a, c.b), &mask.edges, &mut mask.near);
        budget.charge(mask.near.len())?;
        cuts.extend(
            mask.near
                .iter()
                .filter_map(|&i| intersection(c.a, c.b, mask.edges[i])),
        );
        cuts.sort_unstable_by(f64::total_cmp);
        for pair in cuts.windows(2) {
            let (t, u) = (pair[0], pair[1]);
            let at = |x: f64| c.a + (c.b - c.a) * x;
            if t == u || mask.contains(at((t + u) * 0.5), budget)? {
                continue;
            }
            if result.len() == super::MAX_CHORDS {
                return Err(WallError::ComplexLayer(budget.layer));
            }
            result.push(Chord {
                a: at(t),
                b: at(u),
                start: c.start + (c.end - c.start) * t,
                end: c.start + (c.end - c.start) * u,
                ..c
            });
        }
    }
    Ok(result)
}
