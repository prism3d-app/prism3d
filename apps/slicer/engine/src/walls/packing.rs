//! Fit the cross section of a ribbon, counting lines from *both* faces.

use super::{Budget, Microns, Point, Region, WallError, WallSettings, polygon};
use std::collections::BTreeMap;

// A corner clipped by the 90° opening join is not a new feature.
pub(super) fn corners(ring: &[Point]) -> BTreeMap<Point, bool> {
    let mut corners = BTreeMap::new();
    let n = ring.len();
    for i in 0..n {
        let (a, b, c) = (ring[i], ring[(i + 1) % n], ring[(i + 2) % n]);
        let (x, y) = (i64::from(c.x.0 - b.x.0), i64::from(c.y.0 - b.y.0));
        let (u, v) = (i64::from(a.x.0 - b.x.0), i64::from(a.y.0 - b.y.0));
        let cross = x * v - y * u;
        corners.insert(b, cross > 0 && x * u + y * v > 0);
    }
    corners
}

// A pointed rib also includes the shoulders where it joins the body.
// Only ignore the isolated tip of an otherwise wide polygon.
pub(super) fn is_clipped_tip(feature: &Region, corners: &BTreeMap<Point, bool>) -> bool {
    let mut original = feature.boundary.iter().filter_map(|p| corners.get(p));
    original.next() == Some(&true) && original.next().is_none() && feature.holes.is_empty()
}

// A long shallow taper ends in a point after erosion. Its passes need
// the same flat end face as the mask. Elsewhere expanding directly from
// the core avoids magnifying tiny reflex bevels on a second offset.
pub(super) fn tapered(core: &[Region], settings: WallSettings) -> bool {
    let min = i64::from(settings.width.0).pow(2);
    core.iter().any(|r| {
        let ring = &r.boundary;
        (0..ring.len()).any(|i| {
            let (a, b, c) = (
                ring[i],
                ring[(i + 1) % ring.len()],
                ring[(i + 2) % ring.len()],
            );
            let (x, y) = (i64::from(a.x.0 - b.x.0), i64::from(a.y.0 - b.y.0));
            let (u, v) = (i64::from(c.x.0 - b.x.0), i64::from(c.y.0 - b.y.0));
            let dot = x * u + y * v;
            // Both contacts extend at least a line, and less than one
            // line of thickness changes over ten lines of travel.
            dot > min && (x * v - y * u).abs() * 10 < dot
        })
    })
}

// A disconnected sliver of fill which disappears within the count
// hysteresis is better laid as continuous walls. A whole unbroken strip
// only has to meet the normal minimum, even at exactly that width.
pub(super) fn stabilize_fill(
    core: &mut Vec<Region>,
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<(), WallError> {
    let room = 2 * i32::from(settings.count) * settings.maximum_line().0 - 2 * settings.opening().0;
    let margin = Microns(-room.min(settings.width.0 / 6).max(0) / 2);
    let mut retained = Vec::new();
    for part in core.drain(..) {
        let test = polygon::offset(std::slice::from_ref(&part), margin);
        budget.work(&test)?;
        if !test.is_empty() {
            retained.push(part);
        }
    }
    *core = retained;
    Ok(())
}

impl WallSettings {
    // Leave room for the narrowest printable strip between nominal passes.
    pub(super) fn opening(self) -> Microns {
        Microns(i32::from(self.count) * self.width.0 + (self.minimum_line.0 - 1) / 2)
    }

    /// Largest bead allowed during changes of count or at intersections.
    /// A single line must cover everything short of two minimum lines.
    pub fn maximum_line(self) -> Microns {
        Microns(
            (self.minimum_line.0 * 2 - 1)
                .max((self.width.0 * 3 + 1) / 2)
                .min(super::settings::MAX_LINE.0),
        )
    }

    pub(super) fn lines(self, t: Microns) -> u8 {
        let nearest = (t.0 + self.width.0 / 2) / self.width.0;
        let limit = i32::from(self.count) * 2;
        let n = nearest
            .max(2)
            .min(limit)
            .min(t.0 / self.minimum_line.0)
            .max(1);
        u8::try_from(n).expect("at most two faces times the maximum wall count")
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Pack {
    pub count: u8,
    pub thickness: i32,
    outer: i32,
}

impl Pack {
    pub fn new(t: Microns, count: u8, settings: WallSettings) -> Self {
        let min = settings.minimum_line.0;
        let max = settings.maximum_line().0;
        let thickness = t.0.clamp(i32::from(count) * min, i32::from(count) * max);
        // Reserve the outside pair first, shrinking it only if the inner
        // lines would be unprintably thin, or growing it to cap a centre.
        let inside = i32::from(count.saturating_sub(2));
        let outer = if inside > 0 {
            settings.width.0.clamp(
                (thickness - inside * max + 1) / 2,
                (thickness - inside * min) / 2,
            )
        } else {
            0
        };
        Self {
            count,
            thickness,
            outer,
        }
    }

    // Cumulative widths rather than independent rounding preserve the
    // total even when the split falls between grid points.
    fn edge(self, i: u8) -> i32 {
        if self.count <= 2 {
            return (self.thickness * i32::from(i)) / i32::from(self.count);
        }
        if i == 0 {
            return 0;
        }
        if i == self.count {
            return self.thickness;
        }
        let n = i32::from(self.count - 2);
        self.outer + ((self.thickness - 2 * self.outer) * i32::from(i - 1) + n / 2) / n
    }

    pub fn line(self, i: u8) -> (Microns, i32) {
        let a = self.edge(i);
        let b = self.edge(i + 1);
        (Microns(b - a), a + b - self.thickness)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check_pack(pack: Pack) -> i32 {
        let mut edge = 0;
        let mut max = 0;
        for i in 0..pack.count {
            let (w, offset) = pack.line(i);
            assert_eq!(2 * edge + w.0 - pack.thickness, offset);
            assert!((340..=679).contains(&w.0));
            max = max.max(w.0);
            edge += w.0;
        }
        assert_eq!(edge, pack.thickness);
        max
    }
    #[test]
    fn every_micron_is_assigned_once_and_within_the_limits() {
        for count in 1..=4 {
            let settings = WallSettings::try_new(Microns(400), Microns(420), count).unwrap();
            let mut max = 0;
            for t in 340..(i32::from(count) * 840 + 340) {
                let pack = Pack::new(Microns(t), settings.lines(Microns(t)), settings);
                assert_eq!(pack.thickness, t);
                max = max.max(check_pack(pack));
            }
            assert_eq!(max, 679);
        }
    }
}
