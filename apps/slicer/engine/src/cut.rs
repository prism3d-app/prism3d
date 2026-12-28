//! Intersect faces with just the sampling planes they span.

use std::ops::ControlFlow;

use crate::{LayerHeights, Limit, Microns, Point, Progress, SectionError, Triangle, Vertex};

// Ten metres leaves headroom for doubled heights and exact i64 interpolation.
pub(super) const EXTENT: i32 = 10_000_000;
// The 2.05M-face barrel fits twice, with at most 162 MB of input mesh.
const MAX_FACES: usize = 4_500_000;
// Work, not storage: more than ten times the tall fluted column.
const MAX_CUTS: usize = 32_000_000;
// One plane can hold more than twice the 100-dial fixture's 25,600 cuts.
const MAX_ACTIVE: usize = 65_536;
// Bound empty layers too, including the work of a single tall face.
pub(super) const MAX_LAYERS: usize = 10_000;
// Leave regular opportunities to cancel while indexing a large mesh.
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

// Index each face once, at its first plane. The sweep carries only faces
// that still cross the next plane, never a stack of intermediate sections.
#[derive(Clone, Copy)]
pub(super) struct Span {
    face: u32,
    end: u16,
}

pub(super) async fn planes(
    mesh: &[Triangle],
    heights: LayerHeights,
    checkpoint: &mut impl AsyncFnMut(Progress) -> ControlFlow<()>,
) -> Result<Vec<Vec<Span>>, SectionError> {
    heights.validate()?;
    let total = mesh.len();
    if total > MAX_FACES {
        return Err(Limit::Faces.into());
    }
    let mut planes = Vec::<Vec<Span>>::new();
    let mut remaining = MAX_CUTS;
    for (done, &triangle) in mesh.iter().enumerate() {
        if done.is_multiple_of(CHUNK)
            && checkpoint(Progress::Faces { done, total }).await.is_break()
        {
            return Err(SectionError::Cancelled);
        }
        let range = triangle.layers(heights)?;
        remaining = remaining.checked_sub(range.len()).ok_or(Limit::Cuts)?;
        schedule(&mut planes, done, range)?;
    }
    Ok(planes)
}

fn schedule(
    planes: &mut Vec<Vec<Span>>,
    face: usize,
    range: std::ops::Range<usize>,
) -> Result<(), Limit> {
    if range.is_empty() {
        return Ok(());
    }
    if range.end > planes.len() {
        planes.resize_with(range.end, Vec::new);
    }
    let starts = &mut planes[range.start];
    if starts.len() == MAX_ACTIVE {
        return Err(Limit::Section);
    }
    starts.push(Span {
        face: u32::try_from(face).expect("face budget fits in u32"),
        end: u16::try_from(range.end).expect("layer budget fits in u16"),
    });
    Ok(())
}

pub(super) fn plane(
    mesh: &[Triangle],
    heights: LayerHeights,
    index: usize,
    active: &mut Vec<Span>,
    starts: Vec<Span>,
) -> Result<Vec<Segment>, Limit> {
    active.retain(|span| usize::from(span.end) > index);
    if active.len() + starts.len() > MAX_ACTIVE {
        return Err(Limit::Section);
    }
    active.extend(starts);
    let plane = heights.twice_midpoint(index);
    Ok(active
        .iter()
        .map(|span| {
            let face = usize::try_from(span.face).expect("face index came from this mesh");
            mesh[face].cut(plane)
        })
        .filter(|cut| cut.from != cut.to)
        .collect())
}

impl Triangle {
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
