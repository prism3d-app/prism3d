//! Printer-wide evidence. Displayed hours can change without adding work to the progress cursor.

mod evidence;
mod store;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use chrono::{DateTime, TimeDelta, Utc};
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Pool, Read, Transaction};

pub(super) use evidence::{Evidence, Reported, Watcher, millis as print_millis};
use store::Snapshot;

/// The origin of the displayed total, independent of its progress cursor.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HoursSource {
    #[default]
    Unknown,
    Reported,
    Observed,
    Manual,
    Corrected,
}

/// Cumulative seconds and their provenance. A missing total is not zero.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct HoursReading {
    pub seconds: Option<i64>,
    pub source: HoursSource,
    pub partial: bool,
    pub resettable: bool,
    pub progress_seconds: Option<i64>,
    pub reported_seconds: Option<i64>,
    pub reported_at: Option<DateTime<Utc>>,
    pub baseline_seconds: Option<i64>,
    pub baseline_at: Option<DateTime<Utc>>,
    pub baseline_by: Option<Uuid>,
}

impl Default for HoursReading {
    fn default() -> Self {
        Self {
            seconds: None,
            source: HoursSource::Unknown,
            partial: true,
            resettable: false,
            progress_seconds: None,
            reported_seconds: None,
            reported_at: None,
            baseline_seconds: None,
            baseline_at: None,
            baseline_by: None,
        }
    }
}

/// An hours correction could not be applied.
#[derive(Debug, thiserror::Error)]
pub(crate) enum HoursError {
    #[error("print seconds must be nonnegative")]
    InvalidSeconds,
    #[error("there is no printer-reported total")]
    NoReportedTotal,
    #[error("could not store printer-hours evidence")]
    Database(#[from] sqlx::Error),
}

/// Printer-hours reads and writes in the Machines owner database.
pub(crate) struct HoursStore;

impl HoursStore {
    /// Read the latest accepted evidence, even if the printer is offline now.
    /// # Errors
    /// Returns a database error if the evidence cannot be read.
    pub(crate) async fn current<'a, 't: 'a>(
        read: impl Into<Read<'a, 't>>,
        printer: Uuid,
    ) -> sqlx::Result<HoursReading> {
        Ok(store::latest(read.into(), printer, None)
            .await?
            .map_or_else(HoursReading::default, |row| row.reading()))
    }

    /// Read the latest evidence for an already admitted set of printers.
    /// # Errors
    /// Returns a database error if the evidence cannot be read.
    pub(crate) async fn current_many<'a, 't: 'a>(
        read: impl Into<Read<'a, 't>>,
        printers: &[Uuid],
    ) -> sqlx::Result<BTreeMap<Uuid, HoursReading>> {
        store::current_many(read.into(), printers).await
    }

    /// Read evidence covering an instant, without assigning a later job or counter delta to it.
    /// # Errors
    /// Returns a database error if the evidence cannot be read.
    pub(crate) async fn as_of<'a, 't: 'a>(
        read: impl Into<Read<'a, 't>>,
        printer: Uuid,
        at: DateTime<Utc>,
    ) -> sqlx::Result<HoursReading> {
        let row = store::latest(read.into(), printer, Some(at)).await?;
        Ok(row
            .filter(|row| at <= row.through_at)
            .map_or_else(HoursReading::default, |row| {
                let mut reading = row.reading();
                // A later confirming repeat is not itself an observation at the requested time.
                if reading.reported_at.is_some_and(|reported| reported > at) {
                    reading.reported_at = None;
                }
                reading
            }))
    }

    /// Fence a completion/reset snapshot against observations and corrections in a write tx.
    /// # Errors
    /// Returns a database error if the fence could not be taken.
    pub(crate) async fn lock(tx: &mut Transaction<'_>, printer: Uuid) -> sqlx::Result<()> {
        store::lock(tx, printer).await
    }

    /// Set starting hours or correct an existing total, without rewriting past snapshots.
    /// The caller must authorize `admin` before starting this mutation.
    /// # Errors
    /// Rejects negative seconds and returns database errors.
    pub(crate) async fn set_total(
        tx: &mut Transaction<'_>,
        printer: Uuid,
        seconds: i64,
        admin: Uuid,
    ) -> Result<HoursReading, HoursError> {
        if seconds < 0 {
            return Err(HoursError::InvalidSeconds);
        }
        let mut next = correction(tx, printer).await?;
        next.baseline_seconds = Some(seconds);
        next.baseline_progress_ms = Some(next.progress_ms);
        next.baseline_at = Some(next.from_at);
        next.baseline_by = Some(admin);
        store::append(tx, &next).await?;
        Ok(next.reading())
    }

    /// Return the display to the printer's counter without changing proven progress.
    /// The caller must authorize this operation.
    /// # Errors
    /// Rejects the change if no printer counter was observed and returns database errors.
    pub(crate) async fn use_reported(
        tx: &mut Transaction<'_>,
        printer: Uuid,
    ) -> Result<HoursReading, HoursError> {
        let mut next = correction(tx, printer).await?;
        if next.reported_ms.is_none() {
            return Err(HoursError::NoReportedTotal);
        }
        if next.baseline_seconds.take().is_some() {
            next.baseline_progress_ms = None;
            next.baseline_by = None;
            next.baseline_at = None;
            store::append(tx, &next).await?;
        }
        Ok(next.reading())
    }
}

async fn correction(tx: &mut Transaction<'_>, printer: Uuid) -> sqlx::Result<Snapshot> {
    HoursStore::lock(tx, printer).await?;
    let latest = store::latest((&mut *tx).into(), printer, None).await?;
    let now = Utc::now();
    // Both engines preserve microseconds. Give an Admin write its own point, even on a tie.
    let now = DateTime::from_timestamp_micros(now.timestamp_micros()).unwrap_or(now);
    let mut next = latest.unwrap_or_else(|| Snapshot::empty(printer, now));
    let at = next
        .through_at
        .checked_add_signed(TimeDelta::microseconds(1))
        .map_or(now, |after| after.max(now));
    next.from_at = at;
    next.through_at = at;
    next.stream = None;
    Ok(next)
}

impl Watcher {
    /// Save evidence and return whether readers should refresh after the commit.
    pub(super) async fn record(
        &mut self,
        pool: &Pool,
        printer: &super::store::Connection,
        evidence: Evidence,
        at: DateTime<Utc>,
    ) -> bool {
        let Some(sample) = self.accept(evidence, at) else {
            return false;
        };
        match evidence::observe(pool, printer.id, printer.revision, sample).await {
            Ok(changed) => changed,
            Err(error) => {
                // Do not extend a historical span across a failed commit.
                self.interrupt();
                tracing::warn!(printer = %printer.id, %error, "print hours were not saved");
                false
            }
        }
    }
}
