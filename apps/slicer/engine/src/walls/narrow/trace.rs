//! Turn medial edges into connected, locally sized paths.

use super::{
    Budget, Candidate, DetailChange, Extrusion, Microns, Path, Point, Region, Role, WallError,
    WallSettings, axis,
};
use crate::polygon;
use num_traits::ToPrimitive;
use std::collections::BTreeMap;
mod tracks;

pub(super) fn area(region: &Region) -> f64 {
    region
        .rings()
        .map(|ring| {
            ring.iter()
                .zip(ring.iter().cycle().skip(1))
                .map(|(a, b)| {
                    f64::from(a.x.0) * f64::from(b.y.0) - f64::from(a.y.0) * f64::from(b.x.0)
                })
                .sum::<f64>()
                / 2.0
        })
        .sum()
}

fn distance(a: Point, b: Point) -> f64 {
    (f64::from(a.x.0 - b.x.0).powi(2) + f64::from(a.y.0 - b.y.0).powi(2)).sqrt()
}

pub(super) fn length(path: &Path) -> f64 {
    let points = path.points();
    let n = points.len() - usize::from(matches!(path, Path::Open(_)));
    points
        .iter()
        .zip(points.iter().cycle().skip(1))
        .take(n)
        .map(|(&a, &b)| distance(a, b))
        .sum()
}

pub(super) fn network(
    feature: &Region,
    wide: &[Region],
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let (spans, unprintable) = axis::spans(feature, wide, settings, budget)?;
    if wide.is_empty() {
        if spans.is_empty() {
            return fallback(feature, island, settings, budget, out);
        }
        if let Some(band) = super::ribbon::straight(&spans)
            && super::ribbon::passes(feature, band, island, settings, budget, out)?
        {
            return Ok(());
        }
    }
    let first = out.len();
    walk(&spans, island, settings, out, feature, budget)?;
    axis::mitres(feature, &mut out[first..], settings, budget)?;
    if incomplete(feature, wide, &out[first..], unprintable) {
        out.push(Candidate::omit(
            island,
            feature.boundary[0],
            DetailChange::Incomplete,
        ));
    }
    Ok(())
}

fn incomplete(feature: &Region, wide: &[Region], parts: &[Candidate], unprintable: f64) -> bool {
    let printed = parts
        .iter()
        .filter_map(|part| part.stroke.as_ref())
        .flat_map(Extrusion::segments)
        .map(|(a, b, w)| distance(a, b) * f64::from(w.0))
        .sum::<f64>();
    // Allow for round ends and intersections counted by both lines.
    let needed = area(feature) - wide.iter().map(area).sum::<f64>() - unprintable;
    // The opening can differ from its source by a few microns along a
    // long edge. Charge that rounding only for mixed wide/narrow regions.
    let rounding = if wide.is_empty() {
        0.
    } else {
        feature
            .rings()
            .map(|r| super::ribbon::perimeter(r))
            .sum::<f64>()
            * 2.
    };
    printed + rounding < 0.90 * needed && !parts.iter().any(|part| part.stroke.is_none())
}

fn walk(
    spans: &[axis::Span],
    island: usize,
    settings: WallSettings,
    out: &mut Vec<Candidate>,
    feature: &Region,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let mut links = BTreeMap::<Point, Vec<usize>>::new();
    for (i, span) in spans.iter().enumerate() {
        links.entry(span.from).or_default().push(i);
        links.entry(span.to).or_default().push(i);
    }
    let mut visited = vec![false; spans.len()];
    prune(
        spans,
        &mut links,
        &mut visited,
        settings.minimum_feature,
        feature,
        budget,
    )?;
    // Start at every terminal and junction. Remaining degree-two components
    // are cycles around holes, not duplicates of the outside.
    for (&start, edges) in links
        .iter()
        .filter(|(_, e)| e.len() != 2)
        .chain(links.iter().filter(|(_, e)| e.len() == 2))
    {
        for &edge in edges {
            if visited[edge] {
                continue;
            }
            let mut chain = Vec::new();
            follow(start, edge, spans, &links, |i, span| {
                visited[i] = true;
                chain.push(span);
            });
            let end = chain.last().expect("unvisited first edge").to;
            trim_points(&mut chain, settings.minimum_line);
            tracks::stabilize(&mut chain, links[&start].len(), links[&end].len(), settings);
            let run = tracks::trim(&mut chain, spans, &links[&start], &links[&end])?;
            let caps = tracks::caps(run, feature, links[&start].len(), links[&end].len(), budget)?;
            let first = out.len();
            place(run, island, settings, out, caps)?;
            // All runs of a branch share a connection, even if the
            // representative position of a warning moves to its shoulder.
            let ring = (start == end && links[&start].len() == 2).then_some(feature.boundary[0]);
            connect(&mut out[first..], [start, end], ring);
        }
    }
    Ok(())
}

fn connect(candidates: &mut [Candidate], ends: [Point; 2], ring: Option<Point>) {
    for candidate in candidates {
        candidate.connection = ends;
        if let Some(at) = ring {
            candidate.feature = at;
        }
    }
}

// A faceted curve may switch nearest edges several times between its
// apex and its first printable disc. Trim that whole end, not just
// the first pair. A thin flat end still follows normal widening rules.
fn trim_points(chain: &mut Vec<axis::Span>, minimum: Microns) {
    let Some(first) = chain.iter().position(|s| s.width >= minimum) else {
        return;
    };
    if chain[chain.len() - 1].tip {
        while chain[chain.len() - 1].width < minimum {
            chain.pop();
        }
    }
    if chain[0].tip {
        chain.drain(..first);
    }
}

// A short convex patch can have only adjacent pairs of edges. Without a
// supported branch, use the longest edge of a safe inset for a single
// minimum bead, if it fits. Keep a warning: this is partial coverage.
fn fallback(
    feature: &Region,
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let at = feature.boundary[0];
    let width = settings.minimum_line;
    let safe = polygon::offset(std::slice::from_ref(feature), Microns(-(width.0 + 1) / 2));
    budget.work(&safe)?;
    let sides = safe
        .iter()
        .flat_map(|r| r.boundary.iter().zip(r.boundary.iter().cycle().skip(1)));
    let longest = sides.max_by(|a, b| distance(*a.0, *a.1).total_cmp(&distance(*b.0, *b.1)));
    if let Some((&a, &b)) = longest
        && distance(a, b) >= f64::from(settings.minimum_feature.0)
    {
        out.push(Candidate::line(
            island,
            at,
            Path::Open(vec![a, b]),
            width,
            settings,
        ));
    }
    out.push(Candidate::omit(island, at, DetailChange::Incomplete));
    Ok(())
}

// A short medial spur caused by a change of nearest site is not another
// wall when the existing junction disc already covers it. Inspect only
// chains terminating in a single tip, never a bridge between junctions.
fn prune(
    spans: &[axis::Span],
    links: &mut BTreeMap<Point, Vec<usize>>,
    visited: &mut [bool],
    minimum: Microns,
    feature: &Region,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let tips = links
        .iter()
        .filter_map(|(&p, adjacent)| (adjacent.len() == 1).then_some(p))
        .collect::<Vec<_>>();
    for tip in tips {
        let mut edges = vec![];
        let node = follow(tip, links[&tip][0], spans, links, |i, _| edges.push(i));
        if links[&node].len() < 3 {
            continue;
        }
        let index = *edges.last().expect("a tip has an outgoing edge");
        let r = f64::from(spans[index].width.0) / 2.;
        if !within_disc(node, r, &edges, spans) {
            continue;
        }
        let reach = r + f64::from(minimum.0) - distance(tip, node);
        if projects(tip, spans[edges[0]], reach, feature, budget)? {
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
    Ok(())
}

// A wide fin can have its entire axis inside the junction disc, yet
// project well beyond it. Count the terminal radius only for a real
// end face. On a rough scan many small site changes end inside the
// disc; their radii measure the main wall, not a new protrusion.
fn projects(
    tip: Point,
    span: axis::Span,
    reach: f64,
    feature: &Region,
    budget: &mut Budget,
) -> Result<bool, WallError> {
    if !span.opposing || f64::from(span.width.0) * 0.5 <= reach {
        return Ok(false);
    }
    let other = if tip == span.from { span.to } else { span.from };
    Ok(tracks::cap(tip, other, span.width, feature, budget)?.is_some())
}

fn within_disc(node: Point, r: f64, edges: &[usize], spans: &[axis::Span]) -> bool {
    edges
        .iter()
        .all(|&e| distance(spans[e].from, node) <= r && distance(spans[e].to, node) <= r)
}

fn follow(
    start: Point,
    mut edge: usize,
    spans: &[axis::Span],
    links: &BTreeMap<Point, Vec<usize>>,
    mut visit: impl FnMut(usize, axis::Span),
) -> Point {
    let mut current = start;
    loop {
        let mut span = spans[edge];
        if current == span.to {
            std::mem::swap(&mut span.from, &mut span.to);
        }
        current = span.to;
        visit(edge, span);
        if current == start {
            break;
        }
        let &[a, b] = links[&current].as_slice() else {
            break;
        };
        edge = if edge == a { b } else { a };
    }
    current
}

fn place(
    chain: &[axis::Span],
    island: usize,
    settings: WallSettings,
    out: &mut Vec<Candidate>,
    caps: [Option<tracks::Cap>; 2],
) -> Result<(), WallError> {
    // Only a change in line count or a clearance check should split a run.
    let class = |s: axis::Span| {
        (
            s.width < settings.minimum_feature,
            s.width < settings.minimum_line,
            s.count,
        )
    };
    let mut start = 0;
    while start < chain.len() {
        let width = chain[start].width;
        let mut end = start + 1;
        while end < chain.len() && class(chain[start]) == class(chain[end]) {
            end += 1;
        }
        let run = &chain[start..end];
        let mut points = Vec::with_capacity(end - start + 1);
        points.push(chain[start].from);
        points.extend(run.iter().map(|s| s.to));
        if chain[start].count > 1 {
            let ends = [
                caps[0].filter(|_| start == 0),
                caps[1].filter(|_| end == chain.len()),
            ];
            tracks::place(&points, island, run, settings, out, ends)?;
        } else {
            let at = points[0];
            let mut candidate = if width < settings.minimum_line {
                Candidate::line(island, at, path(points), width, settings)
            } else {
                Candidate {
                    island,
                    at,
                    connection: [at; 2],
                    feature: at,
                    stroke: Some(Extrusion {
                        role: Role::OuterWall,
                        widths: run
                            .iter()
                            .map(|s| s.width.min(settings.maximum_line()))
                            .collect(),
                        path: path(points),
                    }),
                    change: run
                        .iter()
                        .any(|s| s.width > settings.maximum_line())
                        .then_some(DetailChange::Incomplete),
                    continues: false,
                }
            };
            candidate.continues = start > 0 && chain[start - 1].count == 1;
            out.push(candidate);
        }
        start = end;
    }
    Ok(())
}

fn path(mut points: Vec<Point>) -> Path {
    if points.first() == points.last() {
        points.pop();
        Path::Closed(points)
    } else {
        Path::Open(points)
    }
}

// Clearance gives priority to unmodified lines. Restore traversal order
// afterwards and join successful widenings, never crossing a rejected run.
pub(super) fn emit(candidates: Vec<Candidate>, accepted: Vec<bool>, walls: &mut Vec<Extrusion>) {
    let mut connected = false;
    for (candidate, keep) in candidates.into_iter().zip(accepted) {
        if !keep {
            connected = false;
            continue;
        }
        let stroke = candidate.stroke.expect("accepted candidates have a stroke");
        if connected
            && candidate.continues
            && let Some(previous) = walls.last_mut()
            && let (Path::Open(a), Path::Open(b)) = (&mut previous.path, &stroke.path)
        {
            a.extend_from_slice(&b[1..]);
            previous.widths.extend(stroke.widths);
            if a.first() == a.last() {
                previous.path = path(std::mem::take(a));
            }
        } else {
            walls.push(stroke);
        }
        connected = true;
    }
}
