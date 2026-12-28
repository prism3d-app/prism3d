//! Brute-force checks against every original edge, without spatial pruning.
mod degeneracy;
use super::{Budget, Chord as Span, V, diagram};
use crate::{Microns, Point, Region};
use num_traits::ToPrimitive;

type Shape = (Vec<Point>, Vec<Vec<Point>>);
fn xy(x: f64, y: f64) -> Point {
    Point {
        x: Microns(x.round().to_i32().unwrap()),
        y: Microns(y.round().to_i32().unwrap()),
    }
}
fn junction(radius: f64, angle: f64) -> Shape {
    let (sn, cs) = angle.to_radians().sin_cos();
    let square = |x: f64, y: f64, size: f64, r: f64| {
        let mut ring = Vec::new();
        for (i, (a, b)) in [(size - r, size - r), (r, size - r), (r, r), (size - r, r)]
            .into_iter()
            .enumerate()
        {
            for j in 0..=8 {
                let t = (i.to_f64().unwrap() + f64::from(j) / 8.) * std::f64::consts::FRAC_PI_2;
                let p = xy(x + a + r * t.cos(), y + b + r * t.sin());
                let (u, v) = (f64::from(p.x.0), f64::from(p.y.0));
                ring.push(xy(u * cs - v * sn, u * sn + v * cs));
            }
        }
        ring.dedup();
        ring
    };
    let outside = if radius == 0. { 0. } else { radius + 600. };
    let holes = [(600., 600.), (600., 4600.), (4600., 600.), (4600., 4600.)].map(|(x, y)| {
        let mut r = square(x, y, 3400., radius);
        r.reverse();
        r
    });
    (square(0., 0., 8600., outside), holes.to_vec())
}

fn circle(noise: f64) -> Shape {
    let r = |radius: f64| {
        (0..1000)
            .map(|i| {
                let a = f64::from(i) * std::f64::consts::TAU / 1000.;
                let radius = radius + if i % 2 == 0 { noise } else { -noise };
                xy(radius * a.cos(), radius * a.sin())
            })
            .collect::<Vec<_>>()
    };
    let mut hole = r(2400.);
    hole.reverse();
    (r(3000.), vec![hole])
}

fn dist(a: V, b: V) -> f64 {
    (a.0 - b.0).hypot(a.1 - b.1)
}
fn closest(p: V, a: V, b: V) -> V {
    let dx = b.0 - a.0;
    let dy = b.1 - a.1;
    let length = dx * dx + dy * dy;
    if length == 0. {
        return a;
    }
    let s = (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / length).clamp(0., 1.);
    V(a.0 + dx * s, a.1 + dy * s)
}
fn edges(s: &Shape) -> Vec<(V, V)> {
    std::iter::once(&s.0)
        .chain(&s.1)
        .flat_map(|r| {
            r.iter()
                .zip(r.iter().cycle().skip(1))
                .map(|(&a, &b)| (a.into(), b.into()))
        })
        .collect()
}
fn inside(p: V, boundary: &[(V, V)]) -> bool {
    boundary
        .iter()
        .filter(|&&(a, b)| {
            (a.1 > p.1) != (b.1 > p.1) && p.0 < a.0 + (p.1 - a.1) * (b.0 - a.0) / (b.1 - a.1)
        })
        .count()
        % 2
        != 0
}
fn independent(p: V, edges: &[(V, V)]) -> (f64, f64) {
    let foot = edges
        .iter()
        .map(|&(a, b)| closest(p, a, b))
        .min_by(|&a, &b| dist(p, a).total_cmp(&dist(p, b)))
        .unwrap();
    // A corner belongs to two segments but is only one contact.
    let second = edges
        .iter()
        .map(|&(a, b)| closest(p, a, b))
        .filter(|&q| dist(foot, q) > 1.)
        .map(|q| dist(p, q))
        .fold(f64::INFINITY, f64::min);
    (dist(p, foot), second)
}

#[derive(Default, Debug)]
struct Stats {
    max_work: usize,
    centres: usize,
    endpoint_delta: f64,
    off_axis: usize,
    worst_delta: f64,
    outside: usize,
    samples: usize,
    raw: usize,
    missed: usize,
    worst_gap: f64,
    disconnected: usize,
}
fn reachable(start: usize, spans: &[Span], seen: &mut [bool]) {
    let mut stack = vec![start];
    seen[start] = true;
    while let Some(i) = stack.pop() {
        let a = spans[i];
        for (j, b) in spans.iter().enumerate() {
            if !seen[j]
                && (dist(a.a, b.a) <= 2.
                    || dist(a.a, b.b) <= 2.
                    || dist(a.b, b.a) <= 2.
                    || dist(a.b, b.b) <= 2.)
            {
                stack.push(j);
                seen[j] = true;
            }
        }
    }
}
fn components(spans: &[Span]) -> usize {
    let mut seen = vec![false; spans.len()];
    let mut n = 0;
    for start in 0..spans.len() {
        if seen[start] {
            continue;
        }
        n += 1;
        reachable(start, spans, &mut seen);
    }
    n
}
fn signed_distance(q: V, edges: &[(V, V)]) -> f64 {
    let nearest = edges
        .iter()
        .map(|&(a, b)| dist(q, closest(q, a, b)))
        .fold(f64::INFINITY, f64::min);
    if inside(q, edges) { nearest } else { -nearest }
}

// A maximal disc that fits the wall's own bead has radius at least half
// that width. A disc containing p includes some disc of that minimum radius
// that still contains p. Conversely, every inscribed disc can grow to a
// maximal one. Test membership directly, without using the traced path.
//
// Use a brute-force nearest-edge search at the centre of each square.
// Both boundary distance and distance to p are 1-Lipschitz. Subdivide
// until a whole square is excluded or an inscribed disc is found. Count
// inconclusive submicron cells as ideal coverage, not a free pass.
fn ideal(sample: V, edges: &[(V, V)], r: f64) -> bool {
    let mut search = vec![(sample, r)];
    while let Some((q, h)) = search.pop() {
        let d = dist(sample, q);
        let error = h * 2f64.sqrt();
        if d - error > r {
            continue;
        }
        let clearance = signed_distance(q, edges);
        if clearance + error < r {
            continue;
        }
        if (clearance >= r && d <= r) || error < 0.25 {
            return true;
        }
        let step = h * 0.5;
        search.extend(
            [
                V(step, step),
                V(step, -step),
                V(-step, step),
                V(-step, -step),
            ]
            .map(|d| (q + d, step)),
        );
    }
    false
}
fn compare(s: &Shape, stats: &mut Stats, width: impl Fn(V) -> f64) {
    let mut budget = Budget::default();
    let region = Region {
        boundary: s.0.clone(),
        holes: s.1.clone(),
    };
    let lines = diagram(&region, 840., false, &mut budget).unwrap();
    assert!(budget.work < super::MAX_WORK);
    stats.max_work = stats.max_work.max(budget.work);
    let boundary = edges(s);
    for l in &lines {
        for centre in [l.a, (l.a + l.b) * 0.5, l.b] {
            stats.centres += 1;
            let (nearest, second) = independent(centre, &boundary);
            let delta = second - nearest;
            if centre == l.a || centre == l.b {
                stats.endpoint_delta = stats.endpoint_delta.max(delta);
            }
            stats.worst_delta = stats.worst_delta.max(delta);
            // Moving the centre up to 5 µm off the parabola can change
            // the two distances in opposite directions by 5 µm each.
            stats.off_axis += usize::from(delta > 10.);
            stats.outside += usize::from(!inside(centre, &boundary));
        }
    }
    stats.disconnected += usize::from(components(&lines) != 1);
    coverage(s, stats, width, &lines, &boundary);
}

fn coverage(
    s: &Shape,
    stats: &mut Stats,
    width: impl Fn(V) -> f64,
    lines: &[Span],
    boundary: &[(V, V)],
) {
    // Probe the whole bounding box on a 100 µm lattice; each sample
    // represents a square with a 70.711 µm half diagonal.
    let min_x = s.0.iter().map(|p| p.x.0).min().unwrap();
    let min_y = s.0.iter().map(|p| p.y.0).min().unwrap();
    let max_x = s.0.iter().map(|p| p.x.0).max().unwrap();
    let max_y = s.0.iter().map(|p| p.y.0).max().unwrap();
    for x in (min_x + 50..max_x).step_by(100) {
        for y in (min_y + 50..max_y).step_by(100) {
            let p = V(x.into(), y.into());
            if !inside(p, boundary) {
                continue;
            }
            stats.samples += 1;
            let gap = lines
                .iter()
                .map(|l| {
                    let q = closest(p, l.a, l.b);
                    let radius = l.start + (l.end - l.start) * dist(l.a, q) / dist(l.a, l.b);
                    dist(p, q) - radius
                })
                .fold(f64::INFINITY, f64::min);
            stats.worst_gap = stats.worst_gap.max(gap);
            if gap > 50. * 2f64.sqrt() {
                stats.raw += 1;
                stats.missed += usize::from(check_gap(s, p, boundary, width(p), gap));
            }
        }
    }
}

fn check_gap(s: &Shape, p: V, boundary: &[(V, V)], width: f64, gap: f64) -> bool {
    let in_ideal = ideal(p, boundary, width * 0.5);
    let corner =
        s.0.iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| dist(p, V::from(**a)).total_cmp(&dist(p, V::from(**b))))
            .unwrap();
    eprintln!("sample {p:?} nearest corner {corner:?} gap {gap:.2} ideal {in_ideal}");
    if !in_ideal {
        let n = s.0.len();
        let b = V::from(*corner.1);
        let a = V::from(s.0[(corner.0 + n - 1) % n]);
        let c = V::from(s.0[(corner.0 + 1) % n]);
        assert!(dist(p, b) < width);
        assert!((b.0 - a.0) * (c.1 - b.1) > (c.0 - b.0) * (b.1 - a.1));
    }
    in_ideal
}

#[test]
fn medial_contacts_and_swept_coverage_agree_with_brute_force() {
    let mut seed = 78u32;
    let mut random = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        f64::from(seed) / f64::from(u32::MAX)
    };
    let mut stats = Stats::default();
    for k in 0..64 {
        let n = 7 + k % 13;
        let mut outer = Vec::new();
        let mut hole = Vec::new();
        for i in 0..n {
            let a = (f64::from(i) + 0.1 * random()) * std::f64::consts::TAU / f64::from(n);
            let pos = |r: f64| xy(r * a.cos(), r * a.sin());
            let r = 3000. + random() * 600.;
            outer.push(pos(r));
            hole.push(pos(r - 450. - 180. * random()));
        }
        hole.reverse();
        let shape = (outer, vec![hole]);
        compare(&shape, &mut stats, |p| {
            let inner = shape.1[0]
                .iter()
                .map(|&a| V::from(a))
                .min_by(|a, b| dist(p, *a).total_cmp(&dist(p, *b)))
                .unwrap();
            shape
                .0
                .iter()
                .map(|&a| dist(inner, a.into()))
                .fold(f64::INFINITY, f64::min)
        });
    }
    eprintln!("64 randomized polygons with holes {stats:?}");
    assert_eq!(
        (
            stats.off_axis,
            stats.outside,
            stats.missed,
            stats.disconnected
        ),
        (0, 0, 0, 0)
    );
}

#[test]
fn only_ideal_corner_shortfalls_are_excused() {
    let mut junctions = Stats::default();
    for angle in [0., 10., 37.] {
        eprintln!("angle {angle}");
        compare(&junction(0., angle), &mut junctions, |_| 600.);
        compare(&junction(800., angle), &mut junctions, |_| 600.);
    }
    eprintln!("6 junctions {junctions:?}");
    assert_eq!(junctions.raw, 10);
    let mut taper = Stats::default();
    let rib = vec![xy(0., 0.), xy(10000., 0.), xy(10000., 600.), xy(0., 400.)];
    compare(&(rib, vec![]), &mut taper, |p| 400. + 0.02 * p.0);
    eprintln!("taper {taper:?}");
    assert_eq!(
        (
            taper.off_axis,
            taper.outside,
            taper.missed,
            taper.disconnected
        ),
        (0, 0, 0, 0)
    );
    assert_eq!(
        (
            junctions.off_axis,
            junctions.outside,
            junctions.missed,
            junctions.disconnected
        ),
        (0, 0, 0, 0)
    );
}

#[test]
fn dense_smooth_and_unsimplifiable_rings_stay_inside_the_layer_budget() {
    for noise in [0., 18.] {
        let input = circle(noise);
        let mut stats = Stats::default();
        compare(&input, &mut stats, |_| 600.);
        eprintln!("dense {noise}: {stats:?}");
        assert!(stats.max_work < if noise == 0. { 100_000 } else { 5_000_000 });
        assert_eq!(
            (
                stats.off_axis,
                stats.outside,
                stats.missed,
                stats.disconnected
            ),
            (0, 0, 0, 0)
        );
    }
}
