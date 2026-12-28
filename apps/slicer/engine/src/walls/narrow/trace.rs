//! Turn medial edges into connected, locally sized paths.

use super::{
    Budget, Candidate, DetailChange, Extrusion, Microns, Path, Point, Region, Role, WallError,
    WallSettings, axis,
};
use crate::polygon;
use num_traits::ToPrimitive;
use std::collections::BTreeMap;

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
    let spans = axis::spans(feature, wide, settings, budget)?;
    if spans.is_empty() && wide.is_empty() {
        fallback(feature, island, settings, budget, out)?;
        return Ok(());
    }
    let first = out.len();
    walk(&spans, island, settings, out)?;
    let printed = out[first..]
        .iter()
        .filter_map(|part| part.stroke.as_ref())
        .flat_map(Extrusion::segments)
        .map(|(a, b, w)| distance(a, b) * f64::from(w.0))
        .sum::<f64>();
    // Allow for round ends and intersections counted by both lines.
    let needed = area(feature) - wide.iter().map(area).sum::<f64>();
    if printed < 0.90 * needed && !out[first..].iter().any(|part| part.stroke.is_none()) {
        out.push(Candidate::omit(
            island,
            feature.boundary[0],
            DetailChange::Incomplete,
        ));
    }
    Ok(())
}

fn walk(
    spans: &[axis::Span],
    island: usize,
    settings: WallSettings,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let mut links = BTreeMap::<Point, Vec<usize>>::new();
    for (i, span) in spans.iter().enumerate() {
        links.entry(span.from).or_default().push(i);
        links.entry(span.to).or_default().push(i);
    }
    let mut visited = vec![false; spans.len()];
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
            let chain = follow(start, edge, spans, &links, &mut visited);
            place(&chain, island, settings, out)?;
        }
    }
    Ok(())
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

fn follow(
    start: Point,
    mut edge: usize,
    spans: &[axis::Span],
    links: &BTreeMap<Point, Vec<usize>>,
    visited: &mut [bool],
) -> Vec<axis::Span> {
    let mut chain = Vec::new();
    let mut current = start;
    while !visited[edge] {
        visited[edge] = true;
        let mut span = spans[edge];
        if current == span.to {
            std::mem::swap(&mut span.from, &mut span.to);
        }
        current = span.to;
        chain.push(span);
        let &[a, b] = links[&current].as_slice() else {
            break;
        };
        edge = if edge == a { b } else { a };
    }
    chain
}

fn place(
    chain: &[axis::Span],
    island: usize,
    settings: WallSettings,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    // Only a change in line count or a clearance check should split a run.
    let class = |s: axis::Span| {
        (
            s.width < settings.minimum_feature,
            s.width < settings.minimum_line,
            s.pair,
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
        if chain[start].pair {
            pair(&points, island, run, settings, out)?;
        } else {
            let at = points[0];
            let mut candidate = if width < settings.minimum_line {
                Candidate::line(island, at, path(points), width, settings)
            } else {
                Candidate {
                    island,
                    at,
                    feature: at,
                    stroke: Some(Extrusion {
                        role: Role::OuterWall,
                        widths: run.iter().map(|s| s.width).collect(),
                        path: path(points),
                    }),
                    change: None,
                    continues: false,
                }
            };
            candidate.continues = start > 0 && !chain[start - 1].pair;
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

fn pair(
    points: &[Point],
    island: usize,
    run: &[axis::Span],
    settings: WallSettings,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let widths: Vec<_> = run
        .iter()
        .map(|s| Microns(((s.width.0 + 1) / 2).min(settings.width.0)))
        .collect();
    let closed = points.first() == points.last();
    let offset = |index: usize, sign: f64| -> Result<Point, WallError> {
        let last = widths.len();
        let before = if closed && index == 0 {
            last - 1
        } else {
            index.saturating_sub(1)
        };
        let after = if closed && index == last {
            1
        } else {
            (index + 1).min(last)
        };
        let a = points[before];
        let b = points[after];
        let width = (widths[before].0 + widths[after - 1].0 + 1) / 2;
        let dx = f64::from(b.x.0 - a.x.0);
        let dy = f64::from(b.y.0 - a.y.0);
        let scale = sign * f64::from(width) / (2.0 * (dx * dx + dy * dy).sqrt().max(1.0));
        let p = points[index];
        Ok(Point {
            x: Microns(p.x.0 - (scale * dy).round().to_i32().ok_or(WallError::Limit)?),
            y: Microns(p.y.0 + (scale * dx).round().to_i32().ok_or(WallError::Limit)?),
        })
    };
    for sign in [-1.0, 1.0] {
        let line = (0..points.len())
            .map(|i| offset(i, sign))
            .collect::<Result<Vec<_>, _>>()?;
        out.push(Candidate {
            island,
            at: points[0],
            feature: points[0],
            change: None,
            continues: false,
            stroke: Some(Extrusion {
                role: Role::OuterWall,
                widths: widths.clone(),
                path: path(line),
            }),
        });
    }
    Ok(())
}
