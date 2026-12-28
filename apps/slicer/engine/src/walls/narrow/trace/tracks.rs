//! Lay side-by-side passes in a local frame perpendicular to the branch.

use super::{Budget, Region};
use super::{
    Candidate, Extrusion, Microns, Point, Role, ToPrimitive, WallError, WallSettings, axis::Span,
    distance, path,
};
use crate::walls::packing::Pack;
use std::collections::BTreeMap;

#[derive(Clone, Copy)]
pub(super) struct Cap {
    a: Point,
    outward: (f64, f64),
}

impl Cap {
    fn distance(self, p: Point) -> f64 {
        f64::from(self.a.x.0 - p.x.0) * self.outward.0
            + f64::from(self.a.y.0 - p.y.0) * self.outward.1
    }
    fn extend(self, p: Point, width: Microns) -> Result<Point, WallError> {
        offset(p, self.outward, self.distance(p) - f64::from(width.0) / 2.)
    }
}

// The axis ends a full band radius before a flat end face. Each lane
// instead stops one bead radius from that face. Never extend past a cut
// against a wide body: only an actual source segment can be an end cap.
fn cap(
    p: Point,
    q: Point,
    t: Microns,
    feature: &Region,
    budget: &mut Budget,
) -> Result<Option<Cap>, WallError> {
    budget.work(std::slice::from_ref(feature))?;
    let r = f64::from(t.0) * 0.5;
    let rings = feature
        .rings()
        .flat_map(|r| r.iter().zip(r.iter().cycle().skip(1)));
    for (&a, &b) in rings {
        let len = distance(a, b);
        if len < 2. * r - 12. {
            continue;
        }
        let dx = f64::from(b.x.0 - a.x.0) / len;
        let dy = f64::from(b.y.0 - a.y.0) / len;
        let face = Cap {
            a,
            outward: (dy, -dx),
        };
        let d = face.distance(p);
        let along = f64::from(p.x.0 - a.x.0) * dx + f64::from(p.y.0 - a.y.0) * dy;
        if (d - r).abs() <= 12.
            && face.distance(q) - d > distance(p, q) * 0.99
            && along.min(len - along) >= r - 12.
        {
            return Ok(Some(face));
        }
    }
    Ok(None)
}

pub(super) fn caps(
    run: &[Span],
    feature: &Region,
    start: usize,
    end: usize,
    budget: &mut Budget,
) -> Result<[Option<Cap>; 2], WallError> {
    let mut ends = [None, None];
    let (a, b) = (run[0], run[run.len() - 1]);
    if start == 1 && a.count > 1 && a.opposing {
        ends[0] = cap(a.from, a.to, a.width, feature, budget)?;
    }
    if end == 1 && b.count > 1 && b.opposing {
        ends[1] = cap(b.to, b.from, b.width, feature, budget)?;
    }
    Ok(ends)
}

// A short medial spur caused by a change of nearest site is not another
// wall when the existing junction disc already covers it. Inspect only
// chains terminating in a single tip, never a bridge between junctions.
pub(super) fn prune(spans: &[Span], links: &mut BTreeMap<Point, Vec<usize>>, visited: &mut [bool]) {
    let tips = links
        .iter()
        .filter_map(|(&p, adjacent)| (adjacent.len() == 1).then_some(p))
        .collect::<Vec<_>>();
    for tip in tips {
        let mut edges = vec![];
        let mut node = tip;
        let mut index = links[&tip][0];
        while !visited[index] {
            let s = spans[index];
            node = if node == s.from { s.to } else { s.from };
            edges.push(index);
            let &[a, b] = links[&node].as_slice() else {
                break;
            };
            index = if index == a { b } else { a };
        }
        if links[&node].len() < 3 || edges.is_empty() {
            continue;
        }
        let r = f64::from(spans[index].width.0) / 2.;
        if !within_disc(node, r, &edges, spans) {
            continue;
        }
        for edge in edges {
            visited[edge] = true;
        }
        links
            .get_mut(&node)
            .expect("terminal junction")
            .retain(|&e| e != index);
    }
}

fn within_disc(node: Point, r: f64, edges: &[usize], spans: &[Span]) -> bool {
    edges
        .iter()
        .all(|&e| distance(spans[e].from, node) <= r && distance(spans[e].to, node) <= r)
}

fn retreat(p: Point, q: Point, width: Microns, edges: &[usize], spans: &[Span]) -> f64 {
    if edges.len() < 4 {
        return 0.;
    }
    // Allocate the intersecting strips by the angle bisectors. On each
    // side the overlap removed is a triangle of area r² cot(θ/2)/2.
    // At a six-way junction of equal angles this trims √3/4 of a line.
    let dir = |v: Point| (f64::from(v.x.0 - p.x.0), f64::from(v.y.0 - p.y.0));
    let (x, y) = dir(q);
    let mut cot = [0.0_f64; 2];
    for &i in edges {
        let edge = spans[i];
        let (u, v) = dir(if edge.from == p { edge.to } else { edge.from });
        let cross = x * v - y * u;
        if cross == 0. {
            continue;
        }
        let dot = u * x + v * y;
        let side = usize::from(cross > 0.);
        cot[side] = cot[side].max(((dot * dot + cross * cross).sqrt() + dot) / cross.abs());
    }
    f64::from(width.0) * ((cot[0] + cot[1]) / 8.).min(0.5)
}

fn shorten(mut run: &mut [Span], mut amount: f64, front: bool) -> Result<&mut [Span], WallError> {
    while amount > 0. && !run.is_empty() {
        let last = run.len() - 1;
        let span = &mut run[if front { 0 } else { last }];
        let (p, q) = if front {
            (&mut span.from, span.to)
        } else {
            (&mut span.to, span.from)
        };
        let len = distance(*p, q);
        if amount < len - 1. {
            let shift = |x: i32, y: i32| {
                (f64::from(y - x) * amount / len)
                    .round()
                    .to_i32()
                    .ok_or(WallError::Limit)
            };
            p.x.0 += shift(p.x.0, q.x.0)?;
            p.y.0 += shift(p.y.0, q.y.0)?;
            break;
        }
        amount -= len;
        run = if front {
            &mut run[1..]
        } else {
            &mut run[..last]
        };
    }
    Ok(run)
}

pub(super) fn trim<'a>(
    run: &'a mut [Span],
    spans: &[Span],
    first: &[usize],
    last: &[usize],
) -> Result<&'a [Span], WallError> {
    let a = run[0];
    let b = run[run.len() - 1];
    let start = retreat(a.from, a.to, a.width, first, spans);
    let end = retreat(b.to, b.from, b.width, last, spans);
    if start + end >= distance(a.from, b.to) {
        return Ok(run);
    }
    let run = shorten(run, start, true)?;
    Ok(shorten(run, end, false)?)
}

fn junction(
    branch: impl Iterator<Item = Span>,
    degree: usize,
    settings: WallSettings,
) -> Option<(usize, Microns)> {
    if degree < 3 {
        return None;
    }
    let mut length = 0.;
    for (n, span) in branch.enumerate() {
        if span.opposing && distance(span.from, span.to) > f64::from(settings.minimum_line.0) {
            return Some((n, span.width));
        }
        length += distance(span.from, span.to);
        if length > f64::from(settings.width.0) * 2. {
            break;
        }
    }
    None
}

pub(super) fn stabilize(chain: &mut [Span], start: usize, end: usize, settings: WallSettings) {
    // The radius of a disc at a branch point measures the space shared
    // with the other arms, not the thickness of this arm.
    if let Some((n, width)) = junction(chain.iter().copied(), start, settings) {
        for s in &mut chain[..n] {
            s.width = width;
            s.count = settings.lines(width);
        }
    }
    if let Some((n, width)) = junction(chain.iter().rev().copied(), end, settings) {
        for s in chain.iter_mut().rev().take(n) {
            s.width = width;
            s.count = settings.lines(width);
        }
    }
    bends(chain, settings);
    // Re-use a count near the switch point only while the new thickness
    // still fits between that count's lower and upper bounds.
    hold_count(chain, settings);
}

fn hold_count(chain: &mut [Span], settings: WallSettings) {
    let mut previous = chain[0].count;
    for span in chain {
        let n = i32::from(previous);
        if span.count != previous
            && span.width.0 >= n * settings.minimum_line.0
            && span.width.0 <= n * settings.maximum_line().0
            && (span.width.0 - n * settings.width.0).abs()
                <= settings.width.0 / 2 + settings.width.0 / 6
        {
            span.count = previous;
        }
        previous = span.count;
    }
}

fn bends(chain: &mut [Span], settings: WallSettings) {
    let mut i = 0;
    while i < chain.len() {
        if chain[i].opposing {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < chain.len() && !chain[j].opposing {
            j += 1;
        }
        if i > 0 && j < chain.len() && between_straights(chain[i - 1], chain[j], settings) {
            let width = chain[i - 1].width.max(chain[j].width);
            for s in &mut chain[i..j] {
                s.width = s.width.min(width);
                s.count = settings.lines(s.width);
            }
        }
        i = j;
    }
}

fn between_straights(a: Span, b: Span, settings: WallSettings) -> bool {
    let threshold = f64::from(settings.width.0);
    a.count == b.count && distance(a.from, a.to) > threshold && distance(b.from, b.to) > threshold
}

fn offset(p: Point, normal: (f64, f64), delta: f64) -> Result<Point, WallError> {
    Ok(Point {
        x: Microns(
            p.x.0
                + (normal.0 * delta)
                    .round()
                    .to_i32()
                    .ok_or(WallError::Limit)?,
        ),
        y: Microns(
            p.y.0
                + (normal.1 * delta)
                    .round()
                    .to_i32()
                    .ok_or(WallError::Limit)?,
        ),
    })
}

// Estimate a normal over a bead-sized chord. Differencing two adjacent
// snapped vertices alone magnifies a micron of noise by the entire offset.
fn normals(points: &[Point], half: f64) -> Vec<(f64, f64)> {
    let mut lengths = vec![0.];
    for pair in points.windows(2) {
        lengths.push(lengths[lengths.len() - 1] + distance(pair[0], pair[1]));
    }
    let total = lengths[lengths.len() - 1];
    let closed = points.first() == points.last();
    let step = half.min(total / 4.);
    let at = |t: f64| {
        let t = if closed {
            t.rem_euclid(total)
        } else {
            t.clamp(0., total)
        };
        let i = lengths
            .partition_point(|&v| v < t)
            .clamp(1, lengths.len() - 1);
        let mix = (t - lengths[i - 1]) / (lengths[i] - lengths[i - 1]);
        let lerp = |a: Microns, b: Microns| f64::from(a.0) + mix * f64::from(b.0 - a.0);
        (
            lerp(points[i - 1].x, points[i].x),
            lerp(points[i - 1].y, points[i].y),
        )
    };
    lengths
        .iter()
        .map(|&s| {
            let (x, y) = at(s - step);
            let (u, v) = at(s + step);
            let len = ((u - x).powi(2) + (v - y).powi(2)).sqrt().max(1.);
            ((y - v) / len, (u - x) / len)
        })
        .collect()
}

fn position(packs: &[Pack], pass: u8, i: usize, closed: bool) -> f64 {
    let last = packs.len() - 1;
    let before = if closed && i == 0 {
        last
    } else {
        i.saturating_sub(1)
    };
    let after = if closed && i > last { 0 } else { i.min(last) };
    f64::from(packs[before].line(pass).1 + packs[after].line(pass).1) / 4.
}

pub(super) fn place(
    points: &[Point],
    island: usize,
    run: &[Span],
    settings: WallSettings,
    out: &mut Vec<Candidate>,
    caps: [Option<Cap>; 2],
) -> Result<(), WallError> {
    let count = run[0].count;
    let packs: Vec<_> = run
        .iter()
        .map(|s| Pack::new(s.width, count, settings))
        .collect();
    let closed = points.first() == points.last();
    let normal = normals(points, f64::from(settings.width.0));
    for pass in 0..count {
        let mut line = points
            .iter()
            .zip(&normal)
            .enumerate()
            .map(|(i, (&point, &dir))| offset(point, dir, position(&packs, pass, i, closed)))
            .collect::<Result<Vec<_>, _>>()?;
        let widths: Vec<_> = packs.iter().map(|p| p.line(pass).0).collect();
        let last = packs.len();
        if let Some(cap) = caps[0] {
            line[0] = cap.extend(line[0], widths[0])?;
        }
        if let Some(cap) = caps[1] {
            line[last] = cap.extend(line[last], widths[last - 1])?;
        }
        let role = if pass == 0 || pass + 1 == count {
            Role::OuterWall
        } else {
            Role::InnerWall
        };
        out.push(Candidate {
            island,
            at: points[0],
            feature: points[0],
            stroke: Some(Extrusion {
                role,
                widths,
                path: path(line),
            }),
            change: None,
            continues: false,
        });
    }
    Ok(())
}
