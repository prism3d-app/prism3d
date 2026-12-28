//! Collapse both sides of a uniform orthogonal ribbon onto its centre line.
//! Only accept an exact matching pair on every interval. Anything else needs
//! the sampled diagram, including a change in local thickness.

use std::collections::BTreeMap;

use super::{Microns, Point, Region, Span};

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum Line {
    Row(i32),
    Column(i32),
}

impl Line {
    fn point(self, along: i32) -> Point {
        let (x, y) = match self {
            Self::Row(y) => (along, y),
            Self::Column(x) => (x, along),
        };
        Point {
            x: Microns((x + 1).div_euclid(2)),
            y: Microns((y + 1).div_euclid(2)),
        }
    }
}

// Counterclockwise outsides and clockwise holes both have material on
// their left. Work in half microns until the two sides have matched.
fn corner(a: Point, b: Point, c: Point, width: i32) -> Option<(i32, i32)> {
    if !((a.x == b.x && b.y == c.y) || (a.y == b.y && b.x == c.x)) {
        return None;
    }
    Some((
        2 * b.x.0 - width * (c.y.0 - a.y.0).signum(),
        2 * b.y.0 + width * (c.x.0 - a.x.0).signum(),
    ))
}

#[derive(Default)]
struct Ends {
    forward: i32,
    reverse: i32,
}

pub(super) fn collapse(region: &Region, width: Microns) -> Option<Vec<Span>> {
    let mut lines = BTreeMap::<Line, BTreeMap<i32, Ends>>::new();
    for ring in region.rings() {
        let n = ring.len();
        let centre = |i| {
            corner(
                ring[(i + n - 1) % n],
                ring[i % n],
                ring[(i + 1) % n],
                width.0,
            )
        };
        let mut p = centre(0)?;
        for i in 0..n {
            let q = centre(i + 1)?;
            let a = ring[i];
            let b = ring[(i + 1) % n];
            let (line, start, end, forward) = if a.y == b.y {
                (Line::Row(p.1), p.0, q.0, a.x < b.x)
            } else {
                (Line::Column(p.0), p.1, q.1, a.y < b.y)
            };
            p = q;
            if start == end {
                continue; // end cap
            }
            if forward != (start < end) {
                return None;
            }
            let cuts = lines.entry(line).or_default();
            if forward {
                cuts.entry(start).or_default().forward += 1;
                cuts.entry(end).or_default().forward -= 1;
            } else {
                cuts.entry(end).or_default().reverse += 1;
                cuts.entry(start).or_default().reverse -= 1;
            }
        }
    }
    match_sides(lines, width)
}

fn match_sides(lines: BTreeMap<Line, BTreeMap<i32, Ends>>, width: Microns) -> Option<Vec<Span>> {
    let mut spans = Vec::new();
    for (line, cuts) in lines {
        let (mut prev, mut forward, mut reverse) = (0, 0, 0);
        for (at, ends) in cuts {
            match (forward, reverse) {
                (0, 0) => (),
                (1, 1) => spans.push(Span {
                    from: line.point(prev),
                    to: line.point(at),
                    width,
                }),
                _ => return None,
            }
            prev = at;
            forward += ends.forward;
            reverse += ends.reverse;
        }
    }
    (!spans.is_empty()).then_some(spans)
}
