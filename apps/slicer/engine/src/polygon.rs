//! Keep engine rings canonical and isolate the integer polygon library.

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay::Overlay;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::core::single::SingleIntOverlay;
use i_overlay::i_float::int::angle::Angle;
use i_overlay::i_float::int::point::IntPoint;
use i_overlay::i_shape::int::shape::{IntShape, IntShapes};
use i_overlay::mesh::int::style::{IntLineJoin, IntOutlineStyle};

use crate::cut::Segment;
use crate::{Limit, Microns, Point, Region};

pub(super) fn regions(shapes: IntShapes<i32>) -> Vec<Region> {
    let mut regions = Vec::with_capacity(shapes.len());
    for shape in shapes {
        let mut rings = shape.into_iter().map(canonical_ring);
        let boundary = rings.next().expect("overlay islands have an exterior");
        let mut holes: Vec<_> = rings.collect();
        holes.sort_unstable();
        regions.push(Region { boundary, holes });
    }
    regions.sort_unstable_by(|a, b| a.boundary.cmp(&b.boundary));
    regions
}

fn canonical_ring(ring: Vec<IntPoint>) -> Vec<Point> {
    let mut points = ring
        .into_iter()
        .map(|p| Point {
            x: Microns(p.x),
            y: Microns(p.y),
        })
        .collect::<Vec<_>>();
    let (first, _) = points
        .iter()
        .enumerate()
        .min_by_key(|(_, p)| *p)
        .expect("a polygon has vertices");
    points.rotate_left(first);
    points
}

impl Region {
    pub(crate) fn rings(&self) -> impl Iterator<Item = &Vec<Point>> {
        std::iter::once(&self.boundary).chain(&self.holes)
    }

    pub(crate) fn doubled(&self) -> Self {
        let twice = |ring: &Vec<Point>| {
            ring.iter()
                .map(|p| Point {
                    x: Microns(2 * p.x.0),
                    y: Microns(2 * p.y.0),
                })
                .collect()
        };
        Self {
            boundary: twice(&self.boundary),
            holes: self.holes.iter().map(twice).collect(),
        }
    }

    // A strip exactly W microns across survives erosion by W-1 on
    // a doubled grid. Whole-micron radii cannot distinguish W from W-1.
    pub(crate) fn fits(&self, width: Microns) -> bool {
        width.0 <= 1 || !offset(&[self.doubled()], Microns(1 - width.0)).is_empty()
    }

    fn shape(&self) -> IntShape<i32> {
        self.rings()
            .map(|ring| ring.iter().map(|p| IntPoint::new(p.x.0, p.y.0)).collect())
            .collect()
    }
}

pub(super) fn offset(input: &[Region], by: Microns) -> Vec<Region> {
    // Preserve square corners, but clip mitres sharper than 45 degrees.
    offset_with_join(input, by, IntLineJoin::Miter(Angle::from_bits(1 << 29)))
}

pub(super) fn bevel_offset(input: &[Region], by: Microns) -> Vec<Region> {
    offset_with_join(input, by, IntLineJoin::Bevel)
}

// Opening a taper can produce a nearly zero-angle tip. End its parallel
// passes one radius beyond that tip, not cot(22.5°) radii away, or every
// pair of passes leaves a gap where the printable fill starts.
pub(super) fn wall_offset(input: &[Region], by: Microns) -> Vec<Region> {
    offset_with_join(input, by, IntLineJoin::Miter(Angle::from_bits(1 << 30)))
}

fn offset_with_join(input: &[Region], by: Microns, join: IntLineJoin) -> Vec<Region> {
    let shapes = input.iter().map(Region::shape).collect::<Vec<_>>();
    let style = IntOutlineStyle::new(by.0).line_join(join);
    regions(Overlay::new(0).outline(&shapes, &style))
}

// Before a boolean or offset, bound possible splits with padded source boxes.
// Callers bound the point count and supply padding for their join style.
pub(super) fn count_edge_pairs<'a>(
    input: impl Iterator<Item = &'a Region>,
    pad: Microns,
) -> Result<usize, Limit> {
    let edges = input
        .flat_map(Region::rings)
        .flat_map(|ring| ring.iter().zip(ring.iter().cycle().skip(1)))
        .map(|(a, b)| Segment {
            from: Point {
                x: Microns(a.x.0.min(b.x.0) - pad.0),
                y: Microns(a.y.0.min(b.y.0) - pad.0),
            },
            to: Point {
                x: Microns(a.x.0.max(b.x.0) + pad.0),
                y: Microns(a.y.0.max(b.y.0) + pad.0),
            },
        })
        .collect::<Vec<_>>();
    crate::join::count_crossings(&edges)
}

pub(super) fn difference(input: &[Region], remove: &[Region]) -> Vec<Region> {
    combine(input, remove, OverlayRule::Difference)
}

pub(super) fn intersect(input: &[Region], keep: &[Region]) -> Vec<Region> {
    combine(input, keep, OverlayRule::Intersect)
}

pub(super) fn union(a: &[Region], b: &[Region]) -> Vec<Region> {
    combine(a, b, OverlayRule::Union)
}

fn combine(input: &[Region], other: &[Region], rule: OverlayRule) -> Vec<Region> {
    let subject = input.iter().map(Region::shape).collect::<Vec<_>>();
    let clip = other.iter().map(Region::shape).collect::<Vec<_>>();
    regions(subject.overlay(&clip, rule, FillRule::NonZero))
}

pub(super) fn twice_area(ring: &[Point]) -> i128 {
    ring.iter()
        .zip(ring.iter().cycle().skip(1))
        .map(|(p, q)| i128::from(p.x.0) * i128::from(q.y.0) - i128::from(p.y.0) * i128::from(q.x.0))
        .sum()
}

// During the outward part of an opening a bevel can leave a slit a
// fraction of a micron across. A loop around a real opening must contain
// at least a bead-radius disc even when the source hole is a single point.
pub(super) fn retain_printable_loops(paths: &mut Vec<Region>, width: Microns) {
    // The square inscribed in that disc has area width²/2.
    let printable = |ring: &Vec<Point>| twice_area(ring).abs() >= i128::from(width.0).pow(2);
    paths.retain(|r| printable(&r.boundary));
    for path in paths {
        path.holes.retain(printable);
    }
}
