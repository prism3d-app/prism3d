use std::num::NonZeroU32;

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::measurements_v1::{
    CoverageGap, Finite, GapReason, HistoryPoint, HistorySlice, Observation, Quality, ReadError,
    Reading, Summary, TimeRange,
};

/// Project one authorized series in observation-time and acceptance order.
/// Supply sorted, non-overlapping capture gaps clipped to `range`. Outages
/// come from the observations and the state immediately before `range`.
///
/// # Errors
/// Returns `Unavailable` for inconsistent evidence or `PointBudget` if the
/// reduced graph and all coverage and outage spans cannot fit.
pub(crate) fn project(
    rows: Vec<Observation>,
    range: TimeRange,
    budget: NonZeroU32,
    starts_unavailable: bool,
    gaps: Vec<CoverageGap>,
) -> Result<HistorySlice, ReadError> {
    if !ordered_in_range(&rows, range) {
        return Err(ReadError::Unavailable);
    }

    // A break in capture bounds both display means and any open outage.
    // Only the first stretch can inherit a predecessor's unavailability.
    let mut remaining = rows.as_slice();
    let mut captured = Vec::new();
    let mut spans = Vec::with_capacity(gaps.len());
    let mut start = range.start();
    let mut outage = starts_unavailable.then_some(start);
    for gap in gaps {
        let end = gap.over.start();
        if gap.reason == GapReason::Outage || end < start || gap.over.end() > range.end() {
            return Err(ReadError::Unavailable);
        }
        let count = remaining.iter().take_while(|r| r.observed_at < end).count();
        let (before, after) = remaining.split_at(count);
        if after
            .first()
            .is_some_and(|r| r.observed_at < gap.over.end())
        {
            return Err(ReadError::Unavailable);
        }
        captured.push(Captured { rows: before, end });
        outages(before, outage.take(), end, &mut spans);
        spans.push(gap);
        remaining = after;
        start = gap.over.end();
    }
    captured.push(Captured {
        rows: remaining,
        end: range.end(),
    });
    outages(remaining, outage, range.end(), &mut spans);

    let slots = usize::try_from(budget.get())
        .unwrap_or(usize::MAX)
        .checked_sub(spans.len())
        .ok_or(ReadError::PointBudget)?;
    Ok(HistorySlice {
        summary: summary(&rows),
        points: display(&rows, &captured, slots)?,
        gaps: spans,
    })
}

fn ordered_in_range(rows: &[Observation], range: TimeRange) -> bool {
    rows.is_sorted_by(|a, b| a.series == b.series && a.observed_at <= b.observed_at)
        && rows.first().is_none_or(|r| r.observed_at >= range.start())
        && rows.last().is_none_or(|r| r.observed_at < range.end())
}

struct Captured<'a> {
    rows: &'a [Observation],
    end: DateTime<Utc>,
}

fn outages(
    rows: &[Observation],
    mut outage: Option<DateTime<Utc>>,
    end: DateTime<Utc>,
    gaps: &mut Vec<CoverageGap>,
) {
    let mut record_outage = |start, end| {
        // Recovery at the same instant leaves a marker but no uncovered span.
        if let Some(over) = TimeRange::new(start, end) {
            gaps.push(CoverageGap {
                over,
                reason: GapReason::Outage,
            });
        }
    };
    for row in rows {
        if row.reading == Reading::Unavailable {
            outage.get_or_insert(row.observed_at);
        } else if let Some(start) = outage.take() {
            record_outage(start, row.observed_at);
        }
    }
    if let Some(start) = outage {
        record_outage(start, end);
    }
}

fn measured(row: &Observation) -> Option<Finite> {
    match row.reading {
        Reading::Available {
            quality: Quality::Measured,
            value,
            ..
        } => Some(value),
        Reading::Available {
            quality: Quality::Estimated,
            ..
        }
        | Reading::Unavailable => None,
    }
}

enum Run<'a> {
    Exact(&'a [Observation]),
    Measured {
        rows: &'a [Observation],
        times: usize,
    },
}

fn runs(rows: &[Observation]) -> impl Iterator<Item = Run<'_>> {
    // Match Machines' graph break, not a capture or outage policy.
    const MAX_STEP: TimeDelta = TimeDelta::seconds(150);
    rows.chunk_by(|a, b| b.observed_at - a.observed_at <= MAX_STEP)
        .flat_map(quality_runs)
}

// A timestamp containing an estimate or outage stays entirely raw: a
// half-open mean cannot express the acceptance order within that instant.
fn quality_runs(mut rows: &[Observation]) -> impl Iterator<Item = Run<'_>> {
    let mut times = rows
        .chunk_by(|a, b| a.observed_at == b.observed_at)
        .peekable();
    let eligible = |group: &&[Observation]| group.iter().all(|row| measured(row).is_some());
    std::iter::from_fn(move || {
        let first = times.next()?;
        if !eligible(&first) {
            return Some(Run::Exact(rows.split_off(..first.len())?));
        }
        let mut len = first.len();
        let mut distinct = 1;
        while let Some(group) = times.next_if(eligible) {
            len += group.len();
            distinct += 1;
        }
        Some(Run::Measured {
            rows: rows.split_off(..len)?,
            times: distinct,
        })
    })
}

fn display(
    rows: &[Observation],
    captured: &[Captured<'_>],
    slots: usize,
) -> Result<Vec<HistoryPoint>, ReadError> {
    if rows.len() <= slots {
        return Ok(rows.iter().copied().map(HistoryPoint::Sample).collect());
    }
    let display_runs = || {
        captured
            .iter()
            .flat_map(|part| runs(part.rows).map(|run| (run, part.end)))
    };
    // Only distinct timestamps can use separate slots in a measured run.
    // Count the capacity up front so ties cannot starve an earlier run.
    let (minimum, mut possible) = display_runs().fold((0, 0), |(min, spare), (run, _)| match run {
        Run::Exact(group) => (min + group.len(), spare),
        Run::Measured { times, .. } => (min + 1, spare + (times - 1)),
    });
    let mut extra = slots
        .checked_sub(minimum)
        .ok_or(ReadError::PointBudget)?
        .min(possible);
    let mut points = Vec::with_capacity(slots);
    let mut offset = 0;
    for (run, end) in display_runs() {
        match run {
            Run::Exact(group) => {
                points.extend(group.iter().copied().map(HistoryPoint::Sample));
                offset += group.len();
            }
            Run::Measured { rows: group, times } => {
                // Both factors are bounded by the graph input limit.
                let share = (extra * (times - 1)).checked_div(possible).unwrap_or(0);
                possible -= times - 1;
                extra -= share;
                for bucket in buckets(group, times, share + 1) {
                    offset += bucket.len();
                    let next = rows.get(offset).map_or(end, |row| row.observed_at.min(end));
                    points.push(point(bucket, next));
                }
            }
        }
    }
    Ok(points)
}

fn buckets(
    mut run: &[Observation],
    mut times: usize,
    slots: usize,
) -> impl Iterator<Item = &[Observation]> {
    let mut groups = run.chunk_by(|a, b| a.observed_at == b.observed_at);
    (1..=slots).rev().map(move |remaining| {
        let count = times.div_ceil(remaining);
        let len = groups.by_ref().take(count).map(|group| group.len()).sum();
        times -= count;
        run.split_off(..len)
            .expect("groups partition the measured run")
    })
}

fn point(bucket: &[Observation], next: DateTime<Utc>) -> HistoryPoint {
    let first = bucket.first().expect("display buckets are nonempty");
    if bucket.len() == 1 {
        return HistoryPoint::Sample(*first);
    }
    let last = bucket.last().expect("display buckets are nonempty");
    // Include the final sample, but do not claim the silence after it.
    // A following leap second can precede Chrono's next ordinary instant.
    let end = last
        .observed_at
        .checked_add_signed(TimeDelta::nanoseconds(1))
        .unwrap_or(next)
        .min(next);
    HistoryPoint::Mean {
        over: TimeRange::new(first.observed_at, end).expect("the next timestamp is distinct"),
        value: summary(bucket)
            .expect("only measured samples are reduced")
            .mean,
        last_target: bucket.iter().rev().find_map(|row| match row.reading {
            Reading::Available { target, .. } => target,
            Reading::Unavailable => None,
        }),
    }
}

fn summary(rows: &[Observation]) -> Option<Summary> {
    let measured = rows.iter().filter_map(measured);
    let mut values = measured.clone();
    let mut min = values.next()?;
    let mut max = min;
    let mut count = NonZeroU32::MIN;
    for value in values {
        count = count
            .checked_add(1)
            .expect("the graph input limit fits u32");
        if value.get() < min.get() {
            min = value;
        }
        if value.get() > max.get() {
            max = value;
        }
    }

    // Reserve headroom for the whole batch, not for the largest value's
    // exponent. A power of two keeps the scaling exact for normal results.
    let n = f64::from(count.get());
    let scale = 2.0 * f64::from(count.get().next_power_of_two());
    let mut sum: f64 = 0.0;
    let mut correction = 0.0;
    for value in measured {
        let term = value.get() / scale;
        let next = sum + term;
        let lost = if sum.abs() >= term.abs() {
            (sum - next) + term
        } else {
            (term - next) + sum
        };
        // Keep compensation in the original units, including any low bits
        // lost when a tiny term rounded to a subnormal or zero.
        correction += lost * scale + (value.get() - term * scale);
        sum = next;
    }
    let mean = (sum / (n / scale) + correction / n).clamp(min.get(), max.get());
    Some(Summary {
        count: count.into(),
        mean: Finite::new(mean).expect("the bounded mean lies between finite extrema"),
        min,
        max,
    })
}

#[cfg(test)]
mod tests;
