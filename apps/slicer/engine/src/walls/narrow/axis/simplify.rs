//! Only replace a run by a chord if the run stays in a five-micron
//! tube and moves monotonically along the chord. Reject the reduction
//! if the swept strip can touch any nonincident edge or another ring.

use super::{Bounds, Edge, Index, Point, V, edges};

const ERROR: f64 = 5.;

fn fits(points: &[Point]) -> bool {
    let a = V::from(points[0]);
    let ab = V::from(points[points.len() - 1]) - a;
    let limit = ab.norm2() * ERROR * ERROR;
    let mut prev = 0.;
    for pair in points.windows(2) {
        let p = V::from(pair[1]) - a;
        let projection = p.dot(ab);
        if projection <= prev || p.dot(ab.left()).powi(2) > limit {
            return false;
        }
        prev = projection;
    }
    for w in points.windows(3) {
        let p = V::from(w[1]);
        let u = p - V::from(w[0]);
        let v = V::from(w[2]) - p;
        if u.dot(v) <= u.left().dot(v).abs() {
            return false;
        }
    }
    true
}

fn signed(r: &[Point]) -> i128 {
    r.iter()
        .zip(r.iter().cycle().skip(1))
        .map(|(a, b)| i128::from(a.x.0) * i128::from(b.y.0) - i128::from(b.x.0) * i128::from(a.y.0))
        .sum()
}

// Nonincident edges are checked against the entire swept strip. Incident
// edges may meet the chord only at the shared endpoint, never double back.
fn backtracks(ring: &[Point]) -> bool {
    let n = ring.len();
    (0..n).any(|i| {
        let b = V::from(ring[i]);
        let a = V::from(ring[(i + n - 1) % n]) - b;
        let c = V::from(ring[(i + 1) % n]) - b;
        a.left().dot(c) == 0. && a.dot(c) > 0.
    })
}

pub(super) fn clear(a: V, b: V, e: Edge) -> bool {
    let u = b - a;
    let d = (e.b - e.a).left();
    if (e.a - a).dot(u.left()).signum() != (e.b - a).dot(u.left()).signum()
        && (a - e.a).dot(d).signum() != (b - e.a).dot(d).signum()
    {
        return false;
    }
    let distance = |p: V| {
        let delta = p - a;
        (delta - u * (delta.dot(u) / u.norm2()).clamp(0., 1.)).norm2()
    };
    e.distance2(a)
        .min(e.distance2(b))
        .min(distance(e.a))
        .min(distance(e.b))
        > (2. * ERROR).powi(2)
}

pub(super) fn simplified(s: &super::Region, work: &mut usize) -> Option<Vec<Edge>> {
    let original = edges(s);
    let mut index = None;
    let mut result = vec![];
    let mut near = vec![];
    let mut offset = 0;
    for raw in s.rings() {
        let mut ring = raw.clone();
        ring.dedup();
        if ring.first() == ring.last() {
            ring.pop();
        }
        let n = ring.len();
        if n < 3 {
            continue;
        }
        let reduced = reduce(&ring, offset, &original, &mut index, &mut near, work)?;
        let m = reduced.len();
        if m == n
            || m < 3
            || signed(&ring).signum() != signed(&reduced).signum()
            || backtracks(&reduced)
        {
            result.extend_from_slice(&original[offset..offset + n]);
        } else {
            result.extend((0..m).map(|i| Edge::new(&reduced, i)));
        }
        offset += n;
    }
    Some(result)
}

fn next(ring: &[Point], i: usize, work: &mut usize) -> Option<usize> {
    let mut j = i + 1;
    while j + 1 < ring.len() && fits(&ring[i..=j + 1]) {
        *work += j + 2 - i;
        if *work > super::MAX_WORK {
            return None;
        }
        j += 1;
    }
    Some(j)
}

fn reduce(
    ring: &[Point],
    offset: usize,
    original: &[Edge],
    index: &mut Option<Index>,
    near: &mut Vec<usize>,
    work: &mut usize,
) -> Option<Vec<Point>> {
    let n = ring.len();
    let mut reduced = vec![];
    let mut i = 0;
    while i < n {
        reduced.push(ring[i]);
        let mut j = next(ring, i, work)?;
        if j > i + 1 {
            let a = V::from(ring[i]);
            let b = V::from(ring[j]);
            near.clear();
            index.get_or_insert_with(|| Index::new(original)).near(
                Bounds::edge(a, b).expanded(2. * ERROR),
                original,
                near,
            );
            *work += near.len();
            if *work > super::MAX_WORK {
                return None;
            }
            if near.iter().any(|&k| {
                k != offset + (i + n - 1) % n
                    && !(offset + i..=offset + j).contains(&k)
                    && !clear(a, b, original[k])
            }) {
                j = i + 1;
            }
        }
        i = j;
    }
    Some(reduced)
}
