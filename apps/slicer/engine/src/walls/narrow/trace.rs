//! Turn medial edges into connected, locally sized paths.

use super::{
    Budget, Candidate, DetailChange, Microns, Path, Point, Region, WallError, WallSettings, axis,
};
use num_traits::ToPrimitive;
use std::collections::BTreeMap;

// One fifth of the 50 µm dimensional tolerance. Never merge nearby widths
// across a feature, widening or line-count threshold.
const WIDTH_STEP: u32 = 10;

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

pub(super) fn length(path: &Path) -> f64 {
    let points = path.points();
    let n = points.len() - usize::from(matches!(path, Path::Open(_)));
    points
        .iter()
        .zip(points.iter().cycle().skip(1))
        .take(n)
        .map(|(a, b)| (f64::from(a.x.0 - b.x.0).powi(2) + f64::from(a.y.0 - b.y.0).powi(2)).sqrt())
        .sum()
}

pub(super) fn network(
    feature: &Region,
    island: usize,
    settings: WallSettings,
    budget: &mut Budget,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let spans = axis::spans(feature, settings, budget)?;
    let mut links = BTreeMap::<Point, Vec<usize>>::new();
    for (i, span) in spans.iter().enumerate() {
        links.entry(span.from).or_default().push(i);
        links.entry(span.to).or_default().push(i);
    }
    let mut visited = vec![false; spans.len()];
    let first = out.len();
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
            let chain = follow(start, edge, &spans, &links, &mut visited);
            place(&chain, island, settings, out)?;
        }
    }
    let printed = out[first..]
        .iter()
        .filter_map(|part| part.stroke.as_ref())
        .map(|line| length(&line.path) * f64::from(line.width.0))
        .sum::<f64>();
    // Clipping a branch or an ambiguous end must never look like a complete
    // result. Allow for round ends and intersections counted by both lines.
    if printed < 0.90 * area(feature) && !out[first..].iter().any(|part| part.stroke.is_none()) {
        out.push(Candidate::omit(
            island,
            feature.boundary[0],
            DetailChange::Incomplete,
        ));
    }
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
    // Join nearly equal widths to avoid issuing a path per boundary sample.
    // Never merge across a threshold, even for a one-micron difference.
    let class = |w: Microns| {
        (
            w < settings.minimum_feature,
            w < settings.minimum_line,
            w.0 >= 2 * settings.minimum_line.0,
        )
    };
    let mut start = 0;
    while start < chain.len() {
        let width = chain[start].width;
        let mut end = start + 1;
        while end < chain.len()
            && width.0.abs_diff(chain[end].width.0) <= WIDTH_STEP
            && class(width) == class(chain[end].width)
        {
            end += 1;
        }
        let mut points = Vec::with_capacity(end - start + 1);
        points.push(chain[start].from);
        points.extend(chain[start..end].iter().map(|s| s.to));
        if width.0 >= 2 * settings.minimum_line.0 {
            pair(&points, island, width, settings, out)?;
        } else {
            let at = points[0];
            let path = if points.first() == points.last() {
                points.pop();
                Path::Closed(points)
            } else {
                Path::Open(points)
            };
            out.push(Candidate::line(island, at, path, width, settings));
        }
        start = end;
    }
    Ok(())
}

fn pair(
    points: &[Point],
    island: usize,
    thickness: Microns,
    settings: WallSettings,
    out: &mut Vec<Candidate>,
) -> Result<(), WallError> {
    let width = Microns(((thickness.0 + 1) / 2).min(settings.width.0));
    let offset = |index: usize, sign: f64| -> Result<Point, WallError> {
        let a = points[index.saturating_sub(1)];
        let b = points[(index + 1).min(points.len() - 1)];
        let dx = f64::from(b.x.0 - a.x.0);
        let dy = f64::from(b.y.0 - a.y.0);
        let scale = sign * f64::from(width.0) / (2.0 * (dx * dx + dy * dy).sqrt().max(1.0));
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
        out.push(Candidate::line(
            island,
            points[0],
            Path::Open(line),
            width,
            settings,
        ));
    }
    Ok(())
}
