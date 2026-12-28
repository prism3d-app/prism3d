//! Recover closed directed loops, then union material with nonzero winding.

use std::collections::BTreeMap;

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay::{Overlay, ShapeType};
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::i_float::int::point::IntPoint;

use crate::cut::Segment;
use crate::{Limit, Microns, Point, Region, Section, SectionError, SectionWarning};

mod orientation;
mod sweep;
// A section with more broken edges needs mesh repair, not gap matching.
const MAX_GAPS: usize = 128;
// Only bridge gaps smaller than the 0.05 mm dimensional tolerance.
const MAX_GAP: Microns = Microns(49);
// Allow 96 MB of coordinates; separately limit per-island storage for
// pathological inputs with millions of tiny disconnected triangles.
const MAX_OUTPUT_POINTS: usize = 12_000_000;
const MAX_RINGS: usize = 300_000;

#[derive(Default)]
pub(super) struct Output {
    vertices: usize,
    rings: usize,
}

impl Output {
    pub(super) fn is_empty(&self) -> bool {
        self.vertices == 0
    }

    fn reserve(&mut self, rings: &[Vec<IntPoint>]) -> Result<(), Limit> {
        self.vertices += rings.iter().map(Vec::len).sum::<usize>();
        self.rings += rings.len();
        if self.vertices > MAX_OUTPUT_POINTS || self.rings > MAX_RINGS {
            return Err(Limit::Output);
        }
        Ok(())
    }
}

#[derive(Default)]
struct Junction {
    incoming: usize,
    outgoing: Vec<Point>,
}

type Edges = BTreeMap<Point, Junction>;

pub(super) fn section(
    mut segments: Vec<Segment>,
    layer: usize,
    bottom: Microns,
    top: Microns,
    output: &mut Output,
) -> Result<Section, SectionError> {
    let mut edges = junctions(&segments);
    let mut warnings = Vec::new();
    if let Some(at) = orientation::conflict(&edges) {
        orientation::recover(&mut segments, layer, at, &mut warnings)?;
        edges = junctions(&segments);
    }
    let gaps = close_gaps(&mut edges, layer)?;
    for gap in gaps {
        warnings.push(SectionWarning::JoinedGap {
            from: gap.from,
            to: gap.to,
        });
        segments.push(gap);
    }
    sweep::bound_crossings(&segments)?;
    let mut overlay = Overlay::new(segments.len());
    for junction in edges.values_mut() {
        junction.outgoing.sort_unstable();
    }
    while let Some((&start, _)) = edges.first_key_value() {
        let ring = trace(&mut edges, start);
        overlay.add_contour(&ring, ShapeType::Subject);
    }
    // Consistently wound solids add rather than cancel where they overlap.
    // A through-hole has the opposite winding to its surrounding material.
    let shapes = overlay.overlay(OverlayRule::Subject, FillRule::NonZero);
    let mut regions = Vec::new();
    for shape in shapes {
        output.reserve(&shape)?;
        let mut rings = shape.into_iter().map(canonical_ring);
        let boundary = rings.next().expect("overlay islands have an exterior");
        let mut holes: Vec<_> = rings.collect();
        holes.sort_unstable();
        regions.push(Region { boundary, holes });
    }
    regions.sort_unstable_by(|a, b| a.boundary.cmp(&b.boundary));
    Ok(Section {
        bottom,
        top,
        regions,
        warnings,
    })
}

fn junctions(segments: &[Segment]) -> Edges {
    let mut edges = Edges::new();
    for segment in segments {
        edges
            .entry(segment.from)
            .or_default()
            .outgoing
            .push(segment.to);
        edges.entry(segment.to).or_default().incoming += 1;
    }
    edges
}

fn close_gaps(edges: &mut Edges, layer: usize) -> Result<Vec<Segment>, SectionError> {
    let mut starts = Vec::new();
    let mut ends = Vec::new();
    for (&point, junction) in edges.iter() {
        let count = junction.outgoing.len();
        let excess = count.abs_diff(junction.incoming);
        let points = if count > junction.incoming {
            &mut starts
        } else {
            &mut ends
        };
        if points.len() + excess > MAX_GAPS {
            return Err(Limit::Section.into());
        }
        points.extend(std::iter::repeat_n(point, excess));
    }

    let mut warnings = Vec::new();
    for from in ends {
        // Exact connections win. Only unmatched endpoints participate; never
        // snap a neighbouring closed outline or shrink a small closed hole.
        let (index, to) = starts
            .iter()
            .copied()
            .enumerate()
            .filter(|(_, p)| distance_squared(from, *p) <= i64::from(MAX_GAP.0).pow(2))
            .min_by_key(|(_, p)| (distance_squared(from, *p), *p))
            .ok_or(SectionError::Open { layer, point: from })?;
        starts.swap_remove(index);
        edges
            .get_mut(&from)
            .expect("end is a junction")
            .outgoing
            .push(to);
        warnings.push(Segment { from, to });
    }
    Ok(warnings)
}

fn distance_squared(a: Point, b: Point) -> i64 {
    i64::from(a.x.0 - b.x.0).pow(2) + i64::from(a.y.0 - b.y.0).pow(2)
}

fn trace(edges: &mut Edges, start: Point) -> Vec<IntPoint> {
    let mut ring = Vec::new();
    let mut p = start;
    loop {
        ring.push(IntPoint::new(p.x.0, p.y.0));
        let junction = edges.get_mut(&p).expect("every incoming edge is balanced");
        let next = junction
            .outgoing
            .pop()
            .expect("balanced junction has an exit");
        if junction.outgoing.is_empty() {
            edges.remove(&p);
        }
        p = next;
        if p == start {
            return ring;
        }
    }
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
