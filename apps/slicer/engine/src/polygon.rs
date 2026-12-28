//! Keep engine rings canonical and isolate the integer polygon library.

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay::Overlay;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::core::single::SingleIntOverlay;
use i_overlay::i_float::int::angle::Angle;
use i_overlay::i_float::int::point::IntPoint;
use i_overlay::i_shape::int::shape::{IntShape, IntShapes};
use i_overlay::mesh::int::style::{IntLineJoin, IntOutlineStyle};

use crate::{Microns, Point, Region};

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

    fn shape(&self) -> IntShape<i32> {
        self.rings()
            .map(|ring| ring.iter().map(|p| IntPoint::new(p.x.0, p.y.0)).collect())
            .collect()
    }
}

pub(super) fn offset(input: &[Region], by: Microns) -> Vec<Region> {
    let shapes = input.iter().map(Region::shape).collect::<Vec<_>>();
    // Preserve square corners, but clip mitres sharper than 45 degrees.
    let style = IntOutlineStyle::new(by.0).line_join(IntLineJoin::Miter(Angle::from_bits(1 << 29)));
    regions(Overlay::new(0).outline(&shapes, &style))
}

pub(super) fn difference(input: &[Region], remove: &[Region]) -> Vec<Region> {
    let subject = input.iter().map(Region::shape).collect::<Vec<_>>();
    let clip = remove.iter().map(Region::shape).collect::<Vec<_>>();
    regions(subject.overlay(&clip, OverlayRule::Difference, FillRule::NonZero))
}
