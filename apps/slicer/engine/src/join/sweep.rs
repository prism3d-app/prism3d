//! Count potentially intersecting boxes in O(n log n), even if all X spans overlap.

#[cfg(test)]
mod tests;

use crate::Limit;
use crate::cut::Segment;

// The 100-dial plate already needs tens of thousands of pairs. Bound the
// solver's potential splits to at most twice this count in a single plane.
const MAX_PAIRS: usize = 262_144;

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Event {
    // Starting before ending at the same X includes contacts and vertical edges.
    Start,
    End,
}

pub(crate) fn bound_crossings(segments: &[Segment]) -> Result<(), Limit> {
    count_crossings(segments).map(|_| ())
}

/// Return the number of overlapping boxes, including contacts, within the split limit.
pub(crate) fn count_crossings(segments: &[Segment]) -> Result<usize, Limit> {
    let mut ys = Vec::with_capacity(2 * segments.len());
    let mut events = Vec::with_capacity(2 * segments.len());
    for &Segment { from, to } in segments {
        let low = from.y.min(to.y);
        let high = from.y.max(to.y);
        ys.extend([low, high]);
        events.push((from.x.min(to.x), Event::Start, low, high));
        events.push((from.x.max(to.x), Event::End, low, high));
    }
    ys.sort_unstable();
    ys.dedup();
    events.sort_unstable();
    let rank = |y| ys.binary_search(&y).expect("all endpoints have a rank");
    let mut bottoms = Counts(vec![0; ys.len() + 1]);
    let mut tops = Counts(vec![0; ys.len() + 1]);
    let mut remaining = MAX_PAIRS;
    for (_, event, low, high) in events {
        let (low, high) = (rank(low), rank(high));
        let delta = match event {
            Event::Start => {
                // Of all spans starting at or below high, exclude those
                // ending strictly below low. Count each pair just once.
                let count = bottoms.before(high + 1) - tops.before(low);
                remaining = remaining.checked_sub(count).ok_or(Limit::Section)?;
                1
            }
            Event::End => -1,
        };
        bottoms.update(low, delta);
        tops.update(high, delta);
    }
    Ok(MAX_PAIRS - remaining)
}

/// A Fenwick tree of active endpoint counts, indexed by compressed Y.
struct Counts(Vec<usize>);

impl Counts {
    fn update(&mut self, rank: usize, delta: isize) {
        let mut i = rank + 1;
        while i < self.0.len() {
            self.0[i] = self.0[i]
                .checked_add_signed(delta)
                .expect("each end follows its start");
            i += i.isolate_lowest_one();
        }
    }

    fn before(&self, mut rank: usize) -> usize {
        let mut count = 0;
        while rank > 0 {
            count += self.0[rank];
            rank &= rank - 1;
        }
        count
    }
}
