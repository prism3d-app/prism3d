//! Quantise the diagram only after clipping. A four-way tie can become
//! two nearby three-way vertices when the mesh rotates on a micron grid.

use super::{Budget, Chord, Point, Region, V, WallError, diagram};
use crate::{Microns, WallSettings};
use num_traits::ToPrimitive;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug)]
pub(in crate::walls::narrow) struct Span {
    pub from: Point,
    pub to: Point,
    pub width: Microns,
    pub opposing: bool,
    pub count: u8,
}

#[derive(Default)]
struct Nodes(BTreeMap<(i32, i32), Vec<Point>>);

impl Nodes {
    fn node(&mut self, v: V) -> Result<Point, WallError> {
        let x = v.0.round().to_i32().ok_or(WallError::Limit)?;
        let y = v.1.round().to_i32().ok_or(WallError::Limit)?;
        let key = (x.div_euclid(4), y.div_euclid(4));
        let keys =
            (key.0 - 1..=key.0 + 1).flat_map(|i| (key.1 - 1..=key.1 + 1).map(move |j| (i, j)));
        if let Some(&p) = keys
            .filter_map(|k| self.0.get(&k))
            .flatten()
            .find(|p| (p.x.0 - x).pow(2) + (p.y.0 - y).pow(2) <= 4 * 4)
        {
            return Ok(p);
        }
        let p = Point {
            x: Microns(x),
            y: Microns(y),
        };
        self.0.entry(key).or_default().push(p);
        Ok(p)
    }
}

pub(in crate::walls::narrow) fn spans(
    region: &Region,
    wide: &[Region],
    settings: WallSettings,
    budget: &mut Budget,
) -> Result<(Vec<Span>, f64), WallError> {
    let mut nodes = Nodes::default();
    let mut out = Vec::new();
    let limit = f64::from(settings.opening().0 + settings.width.0);
    // A clipped corner of the wide shell needs the bisector of the
    // two sides meeting at its tip. Thin networks have no such cut.
    let chords = diagram(region, limit, !wide.is_empty(), budget)?;
    let mut unprintable = 0.;
    for mut chord in super::mask::unfilled(chords, wide, budget)? {
        if chord.tip {
            unprintable += chord.trim_tip(f64::from(settings.minimum_line.0) / 2.);
        }
        let a = nodes.node(chord.a)?;
        let b = nodes.node(chord.b)?;
        if a != b {
            chord.convert(a, b, settings, &mut out)?;
        }
        if out.len() > super::MAX_CHORDS {
            return Err(WallError::ComplexLayer(budget.layer));
        }
    }
    out.sort_unstable_by_key(|s| (s.from, s.to, s.width));
    out.dedup_by_key(|s| (s.from, s.to));
    if wide.is_empty() {
        super::opening::protect(&mut out, region, settings, budget)?;
        out.retain(|s| s.from != s.to);
    }
    Ok((out, unprintable))
}

fn cuts(
    start: f64,
    delta: f64,
    settings: WallSettings,
    varying: bool,
) -> Result<Vec<f64>, WallError> {
    let mut cuts = vec![0., 1.];
    if delta == 0. {
        return Ok(cuts);
    }
    for threshold in
        [
            settings.minimum_feature.0,
            settings.minimum_line.0,
            2 * settings.minimum_line.0,
        ]
        .into_iter()
        .chain((3..=i32::from(settings.count) * 2).map(|n| {
            (n * settings.minimum_line.0).max(n * settings.width.0 - settings.width.0 / 2)
        }))
    {
        let t = (f64::from(threshold) - start) / delta;
        cuts.extend((t > 0. && t < 1.).then_some(t));
    }
    if varying {
        // The segment carries its mean width. Keep each end of a linear
        // taper within 10 µm of that value without subdividing by length.
        let n = (delta.abs() / 20.)
            .ceil()
            .to_u32()
            .ok_or(WallError::Limit)?;
        cuts.extend((1..n).map(|i| f64::from(i) / f64::from(n)));
    }
    cuts.sort_unstable_by(f64::total_cmp);
    Ok(cuts)
}

impl Chord {
    // Measure the sub-minimum part only after other sites and the
    // regular-wall mask have clipped the bisector. At distance s down
    // the bisector the disc radius is s sin(half angle), while the
    // cross-section is 2s tan(half angle). Integrate that trapezoid.
    fn trim_tip(&mut self, minimum: f64) -> f64 {
        if self.start > self.end {
            std::mem::swap(&mut self.start, &mut self.end);
            std::mem::swap(&mut self.a, &mut self.b);
        }
        if self.start >= minimum {
            return 0.;
        }
        let v = self.b - self.a;
        let length = v.norm2().sqrt();
        let rise = self.end - self.start;
        let fraction = if self.end <= minimum {
            1.
        } else {
            (minimum - self.start) / rise
        };
        // A convex tip under 90° has a half angle below 45°.
        let cos = (1. - (rise / length).powi(2)).sqrt();
        let skipped = length * fraction * (self.start + minimum.min(self.end)) / cos;
        self.a = self.a + v * fraction;
        self.start = minimum.min(self.end);
        skipped
    }

    fn convert(
        self,
        a: Point,
        b: Point,
        settings: WallSettings,
        out: &mut Vec<Span>,
    ) -> Result<(), WallError> {
        let start = 2. * self.start;
        let delta = 2. * (self.end - self.start);
        let cuts = cuts(start, delta, settings, self.opposing_lines)?;
        let mut p = a;
        for pair in cuts.windows(2) {
            let [t, u] = [pair[0], pair[1]];
            let v = self.a + (self.b - self.a) * u;
            let q = if u == 1. {
                b
            } else {
                Point {
                    x: Microns(v.0.round().to_i32().ok_or(WallError::Limit)?),
                    y: Microns(v.1.round().to_i32().ok_or(WallError::Limit)?),
                }
            };
            if p == q {
                continue;
            }
            let width = (start + delta * (t + u) * 0.5)
                .round()
                .to_i32()
                .ok_or(WallError::Limit)?;
            out.push(Span {
                from: p.min(q),
                to: p.max(q),
                width: Microns(width),
                opposing: self.opposing_lines,
                count: settings.lines(Microns(width)),
            });
            p = q;
        }
        Ok(())
    }
}
