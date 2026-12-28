use std::num::NonZeroU32;

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::measurements_v1::{
    CoverageGap, Finite, GapReason, HistoryPoint, HistorySlice, Observation, Quality, ReadError,
    Reading, Summary, TimeRange,
};

use crate::{TieredHistory, tiers::Ages};

mod grouping;
use grouping::{Run, buckets, runs};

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
    ages: Option<Ages<'_>>,
) -> Result<TieredHistory, ReadError> {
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
        captured.push(Captured {
            rows: before,
            start,
            end,
            outage,
        });
        outages(before, outage.take(), end, &mut spans);
        spans.push(gap);
        remaining = after;
        start = gap.over.end();
    }
    captured.push(Captured {
        rows: remaining,
        start,
        end: range.end(),
        outage,
    });
    outages(remaining, outage, range.end(), &mut spans);

    let slots = usize::try_from(budget.get())
        .unwrap_or(usize::MAX)
        .checked_sub(spans.len())
        .ok_or(ReadError::PointBudget)?;
    // Age and display buckets are views over exact rows. Summing their
    // means would weight an idle minute like a minute of dense readings.
    let stats = summary(&rows);
    let (points, resolution) = display(&rows, &captured, slots, ages)?;
    Ok(TieredHistory {
        slice: HistorySlice {
            summary: stats.map(|s| s.summary),
            points,
            gaps: spans,
        },
        sum: stats.and_then(|s| s.sum),
        resolution,
        latest: rows.last().copied(),
        last_value: rows.iter().rev().find_map(measured),
    })
}

fn ordered_in_range(rows: &[Observation], range: TimeRange) -> bool {
    rows.is_sorted_by(|a, b| a.series == b.series && a.observed_at <= b.observed_at)
        && rows.first().is_none_or(|r| r.observed_at >= range.start())
        && rows.last().is_none_or(|r| r.observed_at < range.end())
}

struct Captured<'a> {
    rows: &'a [Observation],
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    outage: Option<DateTime<Utc>>,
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

struct Capacity {
    minimum: usize,
    possible: usize,
    natural: usize,
    resolution: Option<TimeDelta>,
}

fn capacity(plan: &[Run<'_>], count: usize) -> Capacity {
    // Neither an age bucket nor a tied timestamp can be split for reduction.
    let mut minimum = 0;
    let mut possible = 0;
    let mut natural = count;
    let mut resolution = None;
    for run in plan {
        match run {
            Run::Exact(group) => minimum += group.len(),
            Run::Measured { units, .. } => {
                minimum += 1;
                possible += units.len() - 1;
                for unit in units.iter().filter(|unit| unit.resolution.is_some()) {
                    natural -= unit.len - 1;
                    resolution = resolution.max(unit.resolution);
                }
            }
        }
    }
    Capacity {
        minimum,
        possible,
        natural,
        resolution,
    }
}

fn display(
    rows: &[Observation],
    captured: &[Captured<'_>],
    slots: usize,
    ages: Option<Ages<'_>>,
) -> Result<(Vec<HistoryPoint>, Option<TimeDelta>), ReadError> {
    if ages.is_none() && rows.len() <= slots {
        return Ok((
            rows.iter().copied().map(HistoryPoint::Sample).collect(),
            None,
        ));
    }
    let plan: Vec<_> = captured.iter().flat_map(|part| runs(part, ages)).collect();
    let Capacity {
        minimum,
        mut possible,
        natural,
        resolution,
    } = capacity(&plan, rows.len());
    let mut extra = slots
        .checked_sub(minimum)
        .ok_or(ReadError::PointBudget)?
        .min(possible);
    let mut points = Vec::with_capacity(slots.min(natural));
    let mut offset = 0;
    for run in plan {
        match run {
            Run::Exact(group) => {
                points.extend(group.iter().copied().map(HistoryPoint::Sample));
                offset += group.len();
            }
            Run::Measured {
                rows: group,
                units,
                end,
            } => {
                let spare = units.len() - 1;
                // Both factors are bounded by the graph input limit.
                let share = (extra * spare).checked_div(possible).unwrap_or(0);
                possible -= spare;
                extra -= share;
                for (bucket, width) in buckets(group, units, share + 1, natural > slots) {
                    offset += bucket.len();
                    let next = rows.get(offset).map_or(end, |row| row.observed_at.min(end));
                    points.push(point(bucket, next, width));
                }
            }
        }
    }
    Ok((points, resolution))
}

fn point(
    bucket: &[Observation],
    next: DateTime<Utc>,
    resolution: Option<TimeDelta>,
) -> HistoryPoint {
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
        summary: summary(bucket)
            .expect("only measured samples are reduced")
            .summary,
        resolution,
        last_target: bucket.iter().rev().find_map(|row| match row.reading {
            Reading::Available { target, .. } => target,
            Reading::Unavailable => None,
        }),
    }
}

#[derive(Clone, Copy)]
struct Statistics {
    summary: Summary,
    sum: Option<Finite>,
}

fn summary(rows: &[Observation]) -> Option<Statistics> {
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
    Some(Statistics {
        summary: Summary {
            count: count.into(),
            mean: Finite::new(mean).expect("the bounded mean lies between finite extrema"),
            min,
            max,
        },
        sum: Finite::new(sum * scale + correction),
    })
}

#[cfg(test)]
mod tests;
