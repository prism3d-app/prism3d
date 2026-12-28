//! Sweep perpendicular to the test ribbons every 50 microns. A good
//! whole-part area cannot compensate for one missing or doubled pass.

use super::{IntPoint, IntShapes, WallLayer, footprint, shape};

fn cross(x: f64, a: IntPoint<i32>, b: IntPoint<i32>) -> Option<f64> {
    if (f64::from(a.x) > x * 2.) == (f64::from(b.x) > x * 2.) {
        return None;
    }
    let t = (2. * x - f64::from(a.x)) / f64::from(b.x - a.x);
    Some((f64::from(a.y) + t * f64::from(b.y - a.y)) / 2.)
}

fn intervals(swept: &[i_overlay::i_shape::int::shape::IntShape<i32>], x: f64) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    for fill in swept {
        let mut ends = Vec::new();
        for ring in fill {
            ends.extend(
                ring.iter()
                    .zip(ring.iter().cycle().skip(1))
                    .filter_map(|(&a, &b)| cross(x, a, b)),
            );
        }
        ends.sort_unstable_by(f64::total_cmp);
        let (pairs, left) = ends.as_chunks::<2>();
        assert!(left.is_empty());
        out.extend(pairs.iter().map(|p| (p[0], p[1])));
    }
    out.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    out
}

fn deposited(layer: &WallLayer) -> IntShapes<i32> {
    let mut swept = layer.interior.iter().map(shape).collect::<Vec<_>>();
    for w in layer.walls.iter() {
        footprint(w, &mut swept);
    }
    swept
}

// Across this straight join, every interval must end exactly where
// the next begins. Check both faces of the cut down to the micron.
pub(super) fn rib_join(layer: &WallLayer) {
    let swept = deposited(layer);
    for x in 9000..11_000 {
        let (mut edge, end) = if x < 10_000 {
            (0., 10_000.)
        } else {
            (4350., 5650.)
        };
        let slices = intervals(&swept, f64::from(x) + 0.25);
        for &(low, high) in &slices {
            assert_eq!(low, edge, "x={x}: {slices:?}");
            edge = high;
        }
        assert_eq!(edge, end, "x={x}: {slices:?}");
    }
}

pub(super) fn check(
    layer: &WallLayer,
    range: std::ops::Range<i32>,
    limits: impl Fn(f64) -> (f64, f64),
) {
    let swept = deposited(layer);
    let mut worst = (0., 0.);
    let mut worst_overlap = (0., 0.);
    for sample in range.step_by(50) {
        let x = f64::from(sample) + 0.25;
        let (mut edge, end) = limits(x);
        let slices = intervals(&swept, x);
        let mut gap = 0.;
        let mut overlap = 0.;
        for &(low, high) in &slices {
            gap += (low - edge).max(0.);
            overlap += (edge.min(high) - low).max(0.);
            edge = edge.max(high);
        }
        if overlap > worst_overlap.0 {
            worst_overlap = (overlap, x);
        }
        gap += (end - edge).max(0.);
        if gap > worst.0 {
            worst = (gap, x);
        }
    }
    eprintln!(
        "worst cross section: {:.1} µm gap at {:.1} µm; {:.1} µm overlap at {:.1} µm",
        worst.0, worst.1, worst_overlap.0, worst_overlap.1
    );
    assert!(
        worst_overlap.0 <= 50.,
        "{worst_overlap:?}: {:?}",
        intervals(&swept, worst_overlap.1)
    );
    assert!(
        worst.0 <= 50.,
        "{worst:?}: {:?}",
        intervals(&swept, worst.1)
    );
}
