//! Intersect faces with just the sampling planes they span.

use std::ops::ControlFlow;

use crate::{LayerHeights, Limit, Microns, Point, Progress, SectionError, Triangle, Vertex};

// Ten metres leaves headroom for doubled heights and exact i64 interpolation.
const EXTENT: i32 = 10_000_000;
// Bound both the borrowed mesh (36 MB) and the independently growing cut
// buffers (32 MB of segments, up to twice that with Vec capacity).
const MAX_FACES: usize = 1_000_000;
const MAX_CUTS: usize = 2_000_000;
// Bound empty layers too, including the work of a single tall face.
const MAX_LAYERS: usize = 10_000;
// Leave regular opportunities to cancel on both horizontal and tall faces.
const CHUNK: usize = 4096;

#[derive(Clone, Copy, Debug)]
pub(super) struct Segment {
    pub from: Point,
    pub to: Point,
}

impl LayerHeights {
    fn validate(self) -> Result<(), SectionError> {
        let valid = 1..=EXTENT;
        if !valid.contains(&self.first.0) || !valid.contains(&self.subsequent.0) {
            return Err(SectionError::InvalidHeights);
        }
        Ok(())
    }

    // Count midpoints strictly below z. A vertex on the plane belongs to
    // the lower side; horizontal faces therefore never contribute two cuts.
    fn count_below(self, z: Microns) -> Result<usize, Limit> {
        let rest = 2 * (z.0 - self.first.0) - self.subsequent.0;
        let count = if rest > 0 {
            2 + (rest - 1) / (2 * self.subsequent.0)
        } else {
            i32::from(2 * z.0 > self.first.0)
        };
        let count = usize::try_from(count).expect("nonnegative layer count");
        if count > MAX_LAYERS {
            return Err(Limit::Layers);
        }
        Ok(count)
    }

    pub(super) fn top(self, index: usize) -> Microns {
        // Only called for layers whose midpoint lies inside the volume.
        let n = i32::try_from(index).expect("bounded layer index");
        Microns(self.first.0 + n * self.subsequent.0)
    }

    fn twice_midpoint(self, index: usize) -> i32 {
        if index == 0 {
            return self.first.0;
        }
        2 * self.top(index).0 - self.subsequent.0
    }
}

pub(super) async fn planes(
    mesh: &[Triangle],
    heights: LayerHeights,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<Vec<Segment>>, SectionError> {
    heights.validate()?;
    let total = mesh.len();
    if total > MAX_FACES {
        return Err(Limit::Faces.into());
    }
    let mut planes = Vec::<Vec<Segment>>::new();
    let mut remaining = MAX_CUTS;
    let mut work = CHUNK;
    for (done, &triangle) in mesh.iter().enumerate() {
        if work >= CHUNK {
            if checkpoint(Progress::Faces { done, total }).await.is_break() {
                return Err(SectionError::Cancelled);
            }
            work = 0;
        }
        let range = triangle.layers(heights)?;
        remaining = remaining.checked_sub(range.len()).ok_or(Limit::Cuts)?;
        work += 1 + range.len();
        triangle.add_cuts(&mut planes, heights, range)?;
    }
    Ok(planes)
}

impl Triangle {
    fn add_cuts(
        self,
        planes: &mut Vec<Vec<Segment>>,
        heights: LayerHeights,
        range: std::ops::Range<usize>,
    ) -> Result<(), Limit> {
        if range.end > planes.len() {
            planes.resize_with(range.end, Vec::new);
        }
        for index in range {
            let cut = self.cut(heights.twice_midpoint(index));
            if cut.from == cut.to {
                continue;
            }
            let plane = &mut planes[index];
            if plane.len() == crate::join::MAX_SEGMENTS {
                return Err(Limit::Section);
            }
            plane.push(cut);
        }
        Ok(())
    }

    fn layers(self, heights: LayerHeights) -> Result<std::ops::Range<usize>, SectionError> {
        let mut min = Microns(EXTENT);
        let mut max = Microns(0);
        for vertex in self.0 {
            let xy = -EXTENT..=EXTENT;
            if !xy.contains(&vertex.xy.x.0)
                || !xy.contains(&vertex.xy.y.0)
                || !(0..=EXTENT).contains(&vertex.z.0)
            {
                return Err(SectionError::OutsideVolume(vertex));
            }
            min = min.min(vertex.z);
            max = max.max(vertex.z);
        }
        Ok(heights.count_below(min)?..heights.count_below(max)?)
    }

    fn cut(self, plane: i32) -> Segment {
        // Rotate the lone vertex on one side of the plane to the front.
        // The order of the other two preserves the original face winding.
        let [a, b, c] = self.0;
        let above = |p: Vertex| 2 * p.z.0 > plane;
        let (tip, next, last) = if above(a) == above(b) {
            (c, a, b)
        } else if above(b) == above(c) {
            (a, b, c)
        } else {
            (b, c, a)
        };
        if above(tip) {
            Segment {
                from: intersection(next, tip, plane),
                to: intersection(last, tip, plane),
            }
        } else {
            Segment {
                from: intersection(tip, last, plane),
                to: intersection(tip, next, plane),
            }
        }
    }
}

fn intersection(low: Vertex, high: Vertex, plane: i32) -> Point {
    let span = i64::from(2 * (high.z.0 - low.z.0));
    let rise = i64::from(plane - 2 * low.z.0);
    // Round once to the nearest micron, ties towards positive infinity.
    // The same edge gives the same point from either incident triangle.
    let interpolate = |a: Microns, b: Microns| {
        let step = (rise * i64::from(b.0 - a.0) + span / 2).div_euclid(span);
        Microns(a.0 + i32::try_from(step).expect("step lies between bounded endpoints"))
    };
    Point {
        x: interpolate(low.xy.x, high.xy.x),
        y: interpolate(low.xy.y, high.xy.y),
    }
}
