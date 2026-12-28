//! Fit the cross section of a ribbon, counting lines from *both* faces.

use super::{Microns, Opening, Point, Region, WallSettings};

// A pointed shoulder can disappear from the eroded core entirely.
// Test the source too so the shell always meets the same cut. Before
// insetting, merge grid-sized bevels on the constructed mask only:
// insetting a one-micron segment can amplify it into a long mitre.
pub(super) fn prepare_mask(split: &mut Opening, source: &Region, settings: WallSettings) -> bool {
    if !tapered(&split.core, settings) && !tapered(std::slice::from_ref(source), settings) {
        return false;
    }
    let near = |a: Point, b: Point| a.x.0.abs_diff(b.x.0) <= 2 && a.y.0.abs_diff(b.y.0) <= 2;
    for region in &mut split.wide {
        let ring = &mut region.boundary;
        ring.dedup_by(|a, b| near(*a, *b));
        if ring.len() > 3 && near(ring[0], ring[ring.len() - 1]) {
            ring.pop();
        }
    }
    true
}

// An acute taper ends in a point after erosion. Its passes need
// the same flat end face as the mask. Elsewhere expanding directly from
// the core avoids magnifying tiny reflex bevels on a second offset.
fn tapered(core: &[Region], settings: WallSettings) -> bool {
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
            // Ignore tiny bevels and nearly square turns (less than
            // one part in ten away from perpendicular).
            dot > min && (x * v - y * u).abs() < dot * 10
        })
    })
}

// A disconnected sliver of fill which disappears within the count
// hysteresis is better laid as continuous walls. A whole unbroken strip
// only has to meet the normal minimum, even at exactly that width.
pub(super) fn stabilize_fill(core: &mut Vec<Region>, settings: WallSettings) {
    // With an even minimum, the integer opening took one micron too
    // little from each face. A one-micron core would leave 339, not 340.
    let residual = 2 - settings.minimum_line.0 % 2;
    let room = 2 * i32::from(settings.count) * settings.maximum_line().0 - 2 * settings.opening().0;
    let minimum = if core.len() > 1 {
        residual.max(room.min(settings.width.0 / 6))
    } else {
        residual
    };
    core.retain(|part| part.fits(Microns(minimum)));
}

impl WallSettings {
    // Erosion and expansion each round to the grid in both dimensions.
    // Never discard a remainder wide enough to be a requested feature.
    pub(super) fn significant(self, region: &Region) -> bool {
        region.fits(Microns(self.minimum_feature.0.min(5)))
    }

    pub(super) fn fill_threshold(self) -> Microns {
        Microns(2 * i32::from(self.count) * self.width.0 + self.minimum_line.0)
    }

    // Leave room for the narrowest printable strip between nominal passes.
    pub(super) fn opening(self) -> Microns {
        Microns((self.fill_threshold().0 - 1) / 2)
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
        let widest = self.maximum_line().0;
        let limit = i32::from(self.count) * 2;
        let n = nearest
            .max(2)
            .max((t.0 + widest - 1) / widest)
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
