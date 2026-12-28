//! Approximate the medial axis of a narrow polygon by sampling every edge.
//! Keep the finite Voronoi arcs between opposing sides of the material.

mod orthogonal;

use num_traits::ToPrimitive;
use spade::{DelaunayTriangulation, HasPosition, Point2, Triangulation};

use super::{Budget, Microns, Point, Region, WallError, WallSettings};

type Position = Point2<f64>;

// Each sample is also a triangulation vertex. Limit the temporary diagram
// independently of the number of vertices in the source polygon.
const MAX_SAMPLES: usize = 65_536;

#[derive(Clone, Copy)]
struct Site {
    position: Position,
    start: Point,
    end: Point,
}

impl HasPosition for Site {
    type Scalar = f64;

    fn position(&self) -> Position {
        self.position
    }
}

impl Site {
    fn adjacent(self, other: Self) -> bool {
        self.start == other.start || self.start == other.end || self.end == other.start
    }

    // Measure to the supporting edge, not the sample. Otherwise even a
    // perfectly straight rib gets a wider line between each pair of sites.
    fn distance(self, p: Position) -> f64 {
        let dx = f64::from(self.end.x.0 - self.start.x.0);
        let dy = f64::from(self.end.y.0 - self.start.y.0);
        let x = p.x - f64::from(self.start.x.0);
        let y = p.y - f64::from(self.start.y.0);
        let t = ((x * dx + y * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        ((x - t * dx).powi(2) + (y - t * dy).powi(2)).sqrt()
    }
}

fn sample(region: &Region, pitch: i32, budget: &mut Budget) -> Result<Vec<Site>, WallError> {
    let mut sites = Vec::new();
    for ring in region.rings() {
        let mut start = *ring.last().ok_or(WallError::Limit)?;
        for &end in ring {
            let dx = f64::from(end.x.0 - start.x.0);
            let dy = f64::from(end.y.0 - start.y.0);
            let length = (dx * dx + dy * dy).sqrt();
            let count = (length / f64::from(pitch))
                .ceil()
                .to_u32()
                .ok_or(WallError::Limit)?;
            if sites.len() + usize::try_from(count).expect("bounded edge length") > MAX_SAMPLES {
                return Err(WallError::Limit);
            }
            for i in 0..count {
                let t = f64::from(i) / f64::from(count);
                let position =
                    Position::new(f64::from(start.x.0) + dx * t, f64::from(start.y.0) + dy * t);
                sites.push(Site {
                    position,
                    start,
                    end,
                });
            }
            start = end;
        }
    }
    budget.charge(sites.len())?;
    Ok(sites)
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Span {
    pub from: Point,
    pub to: Point,
    pub width: Microns,
}

pub(super) fn spans(
    region: &Region,
    thickness: Microns,
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<Vec<Span>, WallError> {
    // For constant-width right-angle networks we can recover the exact
    // graph at a cost that depends on corner count, not total edge length.
    if let Some(spans) = orthogonal::collapse(region, thickness) {
        budget.charge(spans.len())?;
        return Ok(spans);
    }
    // Sample at least twice across the smallest retained detail. The pitch
    // floor bounds the diagram on profiles with unusually small thresholds.
    let pitch = (settings.minimum_feature.0 / 2).clamp(10, 100);
    let sites = sample(region, pitch, budget)?;
    let graph =
        DelaunayTriangulation::<Site>::bulk_load_stable(sites).map_err(WallError::Triangulation)?;
    let edges = region.rings().map(Vec::len).sum();
    let mut spans = Vec::new();
    for edge in graph.undirected_voronoi_edges() {
        let [a, b] = edge.as_delaunay_edge().vertices().map(|v| *v.data());
        if a.adjacent(b) {
            continue;
        }
        let [Some(start), Some(end)] = edge.vertices().map(|v| v.position()) else {
            continue;
        };
        let Some(span) = medial(start, end, a, b, settings.width) else {
            continue;
        };
        budget.charge(edges)?;
        if contains(region, span.from, span.to) {
            spans.push(span);
        }
    }
    spans.sort_unstable_by_key(|s| (s.from, s.to, s.width));
    spans.dedup_by_key(|s| (s.from, s.to));
    Ok(spans)
}

fn snap(p: Position) -> Option<Point> {
    // Nearly collinear triples can put a circumcentre arbitrarily far away.
    // A candidate in the model must lie within the input bounds (plus the
    // small margin used by the opening operation).
    let limit = f64::from(crate::cut::EXTENT) * 2.0;
    if p.x.abs() > limit || p.y.abs() > limit {
        return None;
    }
    Some(Point {
        x: Microns(p.x.round().to_i32()?),
        y: Microns(p.y.round().to_i32()?),
    })
}

fn medial(start: Position, end: Position, a: Site, b: Site, nominal: Microns) -> Option<Span> {
    let mid = Position::new((start.x + end.x) * 0.5, (start.y + end.y) * 0.5);
    let r2 = mid.distance_2(a.position);
    // Sites very close together on the same side of a curved outline also
    // have bisectors. Only a chord spanning at least one radius can support
    // a ridge. A distant circumcentre is not a point in this narrow band.
    if a.position.distance_2(b.position) < r2 || r2 > f64::from(nominal.0 * 2).powi(2) {
        return None;
    }
    let x = snap(start)?;
    let y = snap(end)?;
    if x == y {
        return None;
    }
    let width = (a.distance(mid) + b.distance(mid)).round().to_i32()?;
    Some(Span {
        from: x.min(y),
        to: x.max(y),
        width: Microns(width),
    })
}

// Use the doubled midpoint and half-open crossings so a ray passing through
// a boundary vertex toggles exactly once. The section has disjoint rings.
fn contains(region: &Region, from: Point, to: Point) -> bool {
    let x = i64::from(from.x.0) + i64::from(to.x.0);
    let y = i64::from(from.y.0) + i64::from(to.y.0);
    let mut inside = false;
    for ring in region.rings() {
        let mut a = ring[ring.len() - 1];
        for &b in ring {
            let ay = 2 * i64::from(a.y.0);
            let by = 2 * i64::from(b.y.0);
            let cross = (y - ay) * i64::from(b.x.0 - a.x.0)
                - (x - 2 * i64::from(a.x.0)) * i64::from(b.y.0 - a.y.0);
            inside ^= (ay > y) != (by > y) && (cross > 0) == (by > ay);
            a = b;
        }
    }
    inside
}
