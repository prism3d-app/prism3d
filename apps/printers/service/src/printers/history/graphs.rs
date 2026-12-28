//! Convert authorized evidence to panel points. In particular a graph mean
//! is neither a current reading nor a basis for recomputing statistics.

use std::num::NonZeroU32;

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::{
    measurements_v1::{
        BindingScope, CoverageGap, Finite, GapReason, HistoryPoint, ReadError, ReadPurpose,
        Reading, TimeRange,
    },
    printer_v1::Graph,
};
use serde::Serialize;
use uuid::Uuid;

use super::{
    GAP, History, MOST_POINTS, Observed, Point, Pool, Range, Stats, View, bindings, shape, window,
};
use crate::error::{ApiError, ApiResult, internal};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct Gap {
    from: i64,
    to: i64,
    reason: &'static str,
}

impl From<CoverageGap> for Gap {
    fn from(gap: CoverageGap) -> Self {
        Self {
            from: gap.over.start().timestamp(),
            to: gap.over.end().timestamp(),
            reason: gap_reason(gap.reason),
        }
    }
}

pub(in crate::printers) fn gap_reason(reason: GapReason) -> &'static str {
    match reason {
        GapReason::Outage => "outage",
        GapReason::NotCaptured => "not_captured",
        GapReason::Expired => "expired",
        GapReason::Unknown => "unknown",
    }
}

impl Observed {
    async fn graph(&self, binding: BindingScope, interval: TimeRange) -> Result<Graph, ReadError> {
        let grant = self.issuer.issue(binding, ReadPurpose::History)?;
        let budget = NonZeroU32::try_from(u32::try_from(MOST_POINTS).expect("panel budget"))
            .expect("positive panel budget");
        self.port.graph(&grant, interval, budget).await
    }
}

impl History {
    pub(in crate::printers) async fn print_graph(
        &self,
        binding: BindingScope,
        interval: TimeRange,
    ) -> ApiResult<Graph> {
        // A job never falls back to the unscoped legacy panel.
        self.observed()
            .ok_or_else(|| read_error(ReadError::Absent))?
            .graph(binding, interval)
            .await
            .map_err(|error| match error {
                ReadError::PointBudget => ApiError::CodedRefusal {
                    code: "point_budget",
                    reason: "Select a shorter history range.",
                },
                other => read_error(other),
            })
    }

    pub(in crate::printers) async fn panel(
        &self,
        pool: &Pool,
        id: Uuid,
        revision: Uuid,
        key: &str,
        range: Range,
    ) -> ApiResult<(View, Option<BindingScope>)> {
        let end = Utc::now();
        let now = end.timestamp();
        let Some(owner) = self.observed() else {
            let view = self
                .series(pool, id, key, range, now)
                .await
                .map_err(internal("printer history"))?;
            return Ok((view, None));
        };
        let job = self
            .job_start(pool, id)
            .await
            .map_err(internal("printer job"))?;
        let from = window(range, job, now);
        let mut view = shape(Vec::new(), from, now, job);
        let scope = bindings::resolve(pool, id, revision, key)
            .await
            .map_err(internal("printer channel"))?;
        let Some(binding) = scope else {
            return Ok((view, None));
        };
        let start = DateTime::from_timestamp(from, 0).ok_or(ApiError::Internal)?;
        // Narrow the request to the binding; never grant the user-selected
        // window itself or authorize a predecessor's time.
        if let Some(interval) = TimeRange::new(start.max(binding.from), end) {
            let graph = owner.graph(binding, interval).await.map_err(read_error)?;
            view.populate(graph);
        }
        Ok((view, scope))
    }

    pub(in crate::printers) async fn still_bound(
        &self,
        pool: &Pool,
        id: Uuid,
        revision: Uuid,
        key: &str,
        scope: Option<BindingScope>,
    ) -> ApiResult<bool> {
        // An empty result has no channel evidence to disclose. The first
        // poll can bind this key between lookup and admission; that is not
        // a removal. Its commit will also invalidate the empty response.
        if scope.is_none() {
            return Ok(true);
        }
        let current = bindings::resolve(pool, id, revision, key)
            .await
            .map_err(internal("printer channel"))?;
        Ok(scope == current)
    }
}

fn read_error(error: ReadError) -> ApiError {
    tracing::warn!(%error, "printer history unavailable");
    match error {
        ReadError::Forbidden => ApiError::Status(axum::http::StatusCode::FORBIDDEN),
        ReadError::PointBudget => ApiError::Unavailable("Select a shorter history range."),
        ReadError::Absent | ReadError::Unavailable => {
            ApiError::Unavailable("Printer history is unavailable.")
        }
    }
}

impl View {
    fn populate(&mut self, graph: Graph) {
        self.stats = graph
            .slice
            .summary
            .zip(graph.last_value)
            .map(|(stats, last)| Stats {
                now: last.get(),
                avg: stats.mean.get(),
                min: stats.min.get(),
                max: stats.max.get(),
            });
        self.resolution_seconds = graph.resolution.map(|span| span.as_seconds_f64());
        let mut points = self.with_silence(graph.slice.points);
        for span in graph.slice.gaps {
            let at = span.over.start();
            points.push((at, gap(at)));
            self.gaps.push(span.into());
        }
        points.sort_by_key(|(at, _)| *at);
        for (_, point) in points {
            if point.value.is_some() || self.points.last().is_none_or(|p| p.value.is_some()) {
                self.points.push(point);
            }
        }
    }

    // Compare the support of neighboring display points, not the
    // distance between their centers: a regular week may have wide means.
    fn with_silence(&self, samples: Vec<HistoryPoint>) -> Vec<(DateTime<Utc>, Point)> {
        let mut previous: Option<DateTime<Utc>> = None;
        let mut points = Vec::new();
        for item in samples {
            let (start, end, point) = panel_point(item);
            if let Some(prior) = previous
                && start - prior > TimeDelta::seconds(GAP)
            {
                let at = prior + TimeDelta::seconds(1);
                points.push((at, gap(at)));
            }
            points.push((start, point));
            previous = Some(end);
        }
        if let Some(prior) = previous
            && self.to - prior.timestamp() > GAP
        {
            let at = prior + TimeDelta::seconds(1);
            points.push((at, gap(at)));
        }
        points
    }
}

fn gap(at: DateTime<Utc>) -> Point {
    Point {
        at: at.timestamp(),
        value: None,
        target: None,
    }
}

fn panel_point(item: HistoryPoint) -> (DateTime<Utc>, DateTime<Utc>, Point) {
    let (start, end, value, target) = match item {
        HistoryPoint::Sample(sample) => {
            let at = sample.observed_at;
            match sample.reading {
                Reading::Unavailable => return (at, at, gap(at)),
                Reading::Available { value, target, .. } => (at, at, value, target),
            }
        }
        HistoryPoint::Mean {
            over,
            summary,
            last_target,
            ..
        } => (over.start(), over.end(), summary.mean, last_target),
    };
    let point = Point {
        at: start.timestamp(),
        value: Some(value.get()),
        target: target.map(Finite::get),
    };
    (start, end, point)
}

#[cfg(test)]
mod tests;
