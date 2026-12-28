//! Keep the exact UTC support of every item. A display mean is not a
//! sample, a last-known value or a substitute for the owner's statistics.

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::{
    measurements_v1::{CoverageGap, Finite, HistoryPoint, Reading as Value, Summary, TimeRange},
    printer_v1,
};
use serde::Serialize;
use uuid::Uuid;

use super::Request;
use crate::printers::{
    history::{self, bindings::print::Reading},
    http::prints::reading::{Sample, Unit},
};

#[derive(Serialize)]
pub(in crate::printers::http) struct Graph {
    printer_id: Uuid,
    job_id: Uuid,
    capability: Reading,
    channel: Uuid,
    unit: Unit,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    as_of: DateTime<Utc>,
    latest: Option<Sample>,
    age_seconds: Option<f64>,
    stats: Option<Stats>,
    resolution_seconds: Option<f64>,
    points: Vec<Point>,
    gaps: Vec<Gap>,
}

#[derive(Serialize)]
struct Stats {
    count: u64,
    mean: f64,
    min: f64,
    max: f64,
}

impl From<Summary> for Stats {
    fn from(summary: Summary) -> Self {
        Self {
            count: summary.count.get(),
            mean: summary.mean.get(),
            min: summary.min.get(),
            max: summary.max.get(),
        }
    }
}

#[derive(Serialize)]
struct Gap {
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    reason: &'static str,
}

impl From<CoverageGap> for Gap {
    fn from(gap: CoverageGap) -> Self {
        Self {
            from: gap.over.start(),
            to: gap.over.end(),
            reason: history::gap_reason(gap.reason),
        }
    }
}

#[derive(Serialize)]
struct Point {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    break_before: bool,
    #[serde(flatten)]
    data: Data,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Data {
    Sample(Sample),
    Mean {
        from: DateTime<Utc>,
        to: DateTime<Utc>,
        stats: Stats,
        last_target: Option<f64>,
        resolution_seconds: Option<f64>,
    },
}

// Mark the next point, not an invented sample or inferred outage. This
// keeps the owner's combined point and gap budget and preserves tied rows.
fn points(rows: Vec<HistoryPoint>, gaps: &[CoverageGap]) -> Vec<Point> {
    let mut previous = None;
    let mut gaps = gaps.iter().peekable();
    let mut points = Vec::with_capacity(rows.len());
    for row in rows {
        let (start, end, data) = match row {
            HistoryPoint::Sample(row) => (
                row.observed_at,
                (row.reading != Value::Unavailable).then_some(row.observed_at),
                Data::Sample(row.into()),
            ),
            HistoryPoint::Mean {
                over,
                summary,
                last_target,
                resolution,
            } => (
                over.start(),
                Some(over.end()),
                Data::Mean {
                    from: over.start(),
                    to: over.end(),
                    stats: summary.into(),
                    last_target: last_target.map(Finite::get),
                    resolution_seconds: resolution.map(|span| span.as_seconds_f64()),
                },
            ),
        };
        let mut break_before = previous.is_none() && !points.is_empty()
            || previous
                .is_some_and(|at: DateTime<Utc>| start - at > TimeDelta::seconds(history::GAP));
        while gaps.next_if(|gap| gap.over.end() <= start).is_some() {
            break_before = true;
        }
        points.push(Point { break_before, data });
        previous = end;
    }
    points
}

impl Graph {
    pub(super) fn new(
        request: Request,
        interval: TimeRange,
        now: DateTime<Utc>,
        graph: printer_v1::Graph,
    ) -> Self {
        Self {
            printer_id: request.printer,
            job_id: request.job,
            capability: request.query.capability,
            channel: request.query.channel,
            unit: request.query.capability.into(),
            from: interval.start(),
            to: interval.end(),
            as_of: now,
            latest: graph.latest.map(Sample::from),
            age_seconds: graph
                .latest
                .map(|row| (now - row.observed_at).as_seconds_f64()),
            stats: graph.slice.summary.map(Stats::from),
            resolution_seconds: graph.resolution.map(|span| span.as_seconds_f64()),
            points: points(graph.slice.points, &graph.slice.gaps),
            gaps: graph.slice.gaps.into_iter().map(Gap::from).collect(),
        }
    }
}
