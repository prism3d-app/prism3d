//! Partition the original rows, not rounded means. A unit is either one
//! complete age bucket or one distinct raw timestamp in a measured run.

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::measurements_v1::{Observation, TimeRange};

use super::{Ages, Captured, measured};

// Match Machines' graph break, not a capture or outage policy.
const MAX_STEP: TimeDelta = TimeDelta::seconds(150);

pub(super) enum Run<'a> {
    Exact(&'a [Observation]),
    Measured {
        rows: &'a [Observation],
        units: Vec<Unit>,
        end: DateTime<Utc>,
    },
}

pub(super) struct Unit {
    pub len: usize,
    pub resolution: Option<TimeDelta>,
}

// A timestamp containing an estimate or outage stays entirely raw: a
// half-open mean cannot express the acceptance order within that instant.
pub(super) fn runs<'a>(
    part: &Captured<'a>,
    ages: Option<Ages<'_>>,
) -> impl Iterator<Item = Run<'a>> {
    let mut rows = part.rows;
    let mut times = rows
        .chunk_by(|a, b| a.observed_at == b.observed_at)
        .peekable();
    let eligible = |group: &[Observation]| group.iter().all(|row| measured(row).is_some());
    std::iter::from_fn(move || {
        let first = times.next()?;
        if !eligible(first) {
            return Some(Run::Exact(rows.split_off(..first.len())?));
        }
        let mut len = first.len();
        let mut last = first.first()?.observed_at;
        while let Some(group) = times.next_if(|group| {
            group
                .first()
                .is_some_and(|row| row.observed_at - last <= MAX_STEP)
                && eligible(group)
        }) {
            len += group.len();
            last = group.first()?.observed_at;
        }
        // A recovery or a long silence cannot lend coverage to the next
        // bucket. The first run alone may start at the capture boundary.
        let start = if rows.len() == part.rows.len() && part.outage.is_none() {
            part.start
        } else {
            first.first()?.observed_at
        };
        let group = rows.split_off(..len)?;
        let end = match rows.first() {
            Some(next) if next.observed_at - last > MAX_STEP => last
                .checked_add_signed(TimeDelta::nanoseconds(1))
                .unwrap_or(next.observed_at)
                .min(next.observed_at),
            Some(next) => next.observed_at,
            None => part.end,
        };
        let support =
            TimeRange::new(start, end).expect("a measured run covers at least one instant");
        Some(Run::Measured {
            rows: group,
            units: units(group, support, ages),
            end,
        })
    })
}

fn units(mut rows: &[Observation], support: TimeRange, ages: Option<Ages<'_>>) -> Vec<Unit> {
    let mut result = Vec::new();
    while let Some(first) = rows.first() {
        let at = first.observed_at;
        let bucket = ages.and_then(|schedule| schedule.bucket(at, support));
        let len = rows
            .iter()
            .take_while(|row| match bucket {
                Some(over) => row.observed_at < over.end(),
                None => row.observed_at == at,
            })
            .count();
        result.push(Unit {
            len,
            resolution: bucket
                .filter(|_| len > 1)
                .map(|over| over.end() - over.start()),
        });
        rows = rows.split_at(len).1;
    }
    result
}

pub(super) fn buckets(
    mut run: &[Observation],
    units: Vec<Unit>,
    slots: usize,
    reduce: bool,
) -> impl Iterator<Item = (&[Observation], Option<TimeDelta>)> {
    let mut units = units.into_iter();
    (1..=slots).rev().flat_map(move |remaining| {
        let count = units.len().div_ceil(remaining);
        let first = units.next().expect("each slot has at least one unit");
        let len = first.len
            + units
                .by_ref()
                .take(count - 1)
                .map(|unit| unit.len)
                .sum::<usize>();
        let bucket = run
            .split_off(..len)
            .expect("units partition the measured run");
        let resolution = first.resolution.filter(|_| count == 1);
        // Without display pressure even tied raw samples stay separate.
        let chunk = if reduce || resolution.is_some() {
            len
        } else {
            1
        };
        bucket.chunks(chunk).map(move |rows| (rows, resolution))
    })
}
