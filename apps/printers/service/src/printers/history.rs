//! Panel history (ADR 0013). Machines owns the active job and browser keys.
//! Composition selects exactly one history owner before starting sessions.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;

use prism3d_contracts::observations::capture_v1::Phase;
use serde::Serialize;
use uuid::Uuid;

use super::status::PrinterStatus;
use crate::database::Pool;
use shape::shape;

pub(super) mod bindings;
pub use bindings::capture_names;
mod channels;
mod graphs;
pub(super) use graphs::gap_reason;
mod observed;
mod store;
pub(super) use observed::{Observed, Poll};
pub use store::{clear, keep};

/// How often a printer's readings are sampled, in seconds: far coarser than a poll, and fine
/// enough that the shortest range still holds a few hundred samples.
const EVERY: i64 = 60;
/// How long samples are kept, in seconds: the longest range.
const KEPT: i64 = 7 * 24 * 60 * 60;
/// Samples further apart than this have a gap between them, such as while the printer was off.
pub(super) const GAP: i64 = EVERY * 5 / 2;
/// About the most points one answer carries; longer ranges are averaged down to this many, plus
/// the gaps in them.
const MOST_POINTS: usize = 360;

#[derive(Clone, Default)]
pub struct History {
    tracks: Arc<Mutex<HashMap<Uuid, Track>>>,
    observed: Option<Arc<Observed>>,
    pub(super) archives: Option<Arc<crate::print_archives::Reopen>>,
}

#[derive(Default)]
struct Track {
    /// When the last sample was taken, in Unix seconds.
    sampled: Option<i64>,
    /// When samples past the retention period were last deleted, in Unix seconds.
    expired: Option<i64>,
    /// When the current job started, in Unix seconds, while there is one.
    job: Option<ActiveJob>,
}

#[derive(Clone)]
struct ActiveJob {
    native: Option<String>,
    name: Option<String>,
    start: i64,
}

impl ActiveJob {
    fn matches(&self, native: Option<&str>, name: Option<&str>) -> bool {
        super::jobs::matches_job(self.native.as_deref(), self.name.as_deref(), native, name)
    }
}

/// One series' value and target, by key: a toolhead's label, `nozzle`, `bed`, `chamber`, or
/// `fan:` and a fan's label.
pub type Reading = (String, f64, Option<f64>);

/// What to keep: when, and each series the poll read. With no readings, only the samples past
/// the retention period are deleted.
pub struct Sample {
    at: i64,
    readings: Vec<Reading>,
}

/// Which stretch of time a graph shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum Range {
    /// From the current job's start; with no current job, the last 24 hours.
    #[serde(rename = "print")]
    Print,
    #[serde(rename = "6h")]
    SixHours,
    #[serde(rename = "24h")]
    Day,
    #[serde(rename = "48h")]
    TwoDays,
    #[serde(rename = "7d")]
    Week,
}

impl Range {
    fn seconds(self) -> i64 {
        const HOUR: i64 = 60 * 60;
        match self {
            Range::SixHours => 6 * HOUR,
            Range::Print | Range::Day => 24 * HOUR,
            Range::TwoDays => 48 * HOUR,
            Range::Week => KEPT,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct View {
    pub from: i64,
    pub to: i64,
    /// When the current job started, or `None` when there is no current job.
    pub job_started: Option<i64>,
    /// In time order. A `None` value is a gap: the line breaks there.
    pub points: Vec<Point>,
    /// Worked out from every sample in the range, before averaging.
    pub stats: Option<Stats>,
    gaps: Vec<graphs::Gap>,
    resolution_seconds: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Point {
    pub at: i64,
    pub value: Option<f64>,
    pub target: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Stats {
    pub now: f64,
    pub avg: f64,
    pub min: f64,
    pub max: f64,
}

impl History {
    pub(super) fn observed(&self) -> Option<&Arc<Observed>> {
        self.observed.as_ref()
    }

    pub fn forget(&self, id: Uuid) {
        self.tracks.lock().expect("history").remove(&id);
    }

    /// Follows the printer's job, and gives what to keep once an interval: a sample while the
    /// printer answers and the poll read its heaters, and the expiry of old samples regardless.
    pub fn note(&self, id: Uuid, status: &PrinterStatus, now: i64) -> Option<Sample> {
        let mut tracks = self.tracks.lock().expect("history");
        let track = tracks.entry(id).or_default();
        let due = |last: Option<i64>| last.is_none_or(|last| now - last >= EVERY);
        // While the printer does not answer, its job is not known to have ended.
        if status.state != "unavailable" {
            track.job = next_job(track.job.take(), status, now);
        }
        if self.observed.is_some() {
            // The recorder, not the legacy minute timer, selects inputs.
            return None;
        }
        let readings = if due(track.sampled) {
            channels::sample(status)
        } else {
            Vec::new()
        };
        if readings.is_empty() {
            if !due(track.expired) {
                return None;
            }
        } else {
            track.sampled = Some(now);
        }
        track.expired = Some(now);
        Some(Sample { at: now, readings })
    }

    /// One series over a range, from the samples kept.
    pub async fn series(
        &self,
        pool: &Pool,
        id: Uuid,
        key: &str,
        range: Range,
        now: i64,
    ) -> sqlx::Result<View> {
        let job_started = self.job_start(pool, id).await?;
        let from = window(range, job_started, now);
        let raw = store::samples(pool, id, key, from).await?;
        Ok(shape(raw, from, now, job_started))
    }

    async fn job_start(&self, pool: &Pool, id: Uuid) -> sqlx::Result<Option<i64>> {
        Ok(match self.active_job(id) {
            Some(job) => Some(
                store::open_job_start(pool, id, &job)
                    .await?
                    .map_or(job.start, |open| std::cmp::min(open, job.start)),
            ),
            None => None,
        })
    }

    /// When the printer's current job started, while there is one.
    fn active_job(&self, id: Uuid) -> Option<ActiveJob> {
        let tracks = self.tracks.lock().expect("history");
        tracks.get(&id)?.job.clone()
    }
}

/// Where a range starts: This print from the job's start, at most as far back as samples are kept,
/// and the last 24 hours with no current job.
fn window(range: Range, job_started: Option<i64>, now: i64) -> i64 {
    match (range, job_started) {
        (Range::Print, Some(start)) => start.clamp(now - KEPT, now),
        _ => now - range.seconds(),
    }
}

/// The current job and when it started: the same job carries on, a new one starts at its printed
/// time before now, and none is current once the printer reports no job printing or paused.
fn next_job(job: Option<ActiveJob>, status: &PrinterStatus, now: i64) -> Option<ActiveJob> {
    if !matches!(
        channels::phase(status),
        Some(Phase::Print | Phase::Preparation | Phase::Pause)
    ) {
        return None;
    }
    if let Some(mut job) = job
        && ((status.job_id.is_none() && status.job_name.is_none())
            || job.matches(status.job_id.as_deref(), status.job_name.as_deref()))
    {
        if job.native.is_none() {
            job.native.clone_from(&status.job_id);
        }
        return Some(job);
    }
    let printed = status.print_duration.unwrap_or(0.0).max(0.0);
    let printed = crate::numbers::truncated::<i64>(printed.round()).unwrap_or(0);
    Some(ActiveJob {
        name: status.job_name.clone(),
        native: status.job_id.clone(),
        start: now.checked_sub(printed).unwrap_or(now),
    })
}

#[path = "history_shape.rs"]
mod shape;

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;
