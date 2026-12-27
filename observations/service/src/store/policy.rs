//! Control changes and capture admissions share a single optimistic fence.
//! A stale or cancelled writer cannot apply old in-memory sampling progress.

mod codec;
#[cfg(test)]
mod tests;

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    capture_v1::{Configuration, Purpose},
    measurements_v1::{Observation, Series, WriteError},
};
use sea_query::{Expr, ExprTrait, Query};

use super::{
    Failure, Mode, POLICY, Store, Transaction, coverage, retention,
    write::{self, Error},
};
use crate::{
    GraphBinding,
    capture::{Receipt, Selection, choices::SavedRule},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Epoch(i64);

/// A control change not yet dispatched for commit. Dropping it rolls back
/// both the policy and its stream boundaries.
pub(crate) struct Staged {
    tx: Transaction,
    next: Epoch,
}

impl Staged {
    pub(crate) async fn finish(self, pending: &mut Option<Pending>) -> Result<Epoch, WriteError> {
        commit(self.tx, pending, Pending::Control).await?;
        Ok(self.next)
    }
}

/// Set only after all statements have succeeded, before awaiting COMMIT.
/// Never keep an all-off input, even in the in-memory recovery slot.
#[derive(Clone, Copy)]
pub(crate) enum Pending {
    Control,
    Receipt(Observation),
}

pub(crate) enum Recovery {
    RolledBack,
    Recorded(Epoch, Observation),
    Reload(Box<Saved>),
}

pub(crate) struct Saved {
    pub epoch: Epoch,
    pub configuration: Configuration,
    pub archives: Vec<SavedRule>,
    pub applied: Option<DateTime<Utc>>,
}

pub(crate) struct Window {
    pub series: Series,
    pub at: DateTime<Utc>,
    pub enabled: Selection,
    pub resume: bool,
    pub registrations: Vec<GraphBinding>,
}

#[derive(sqlx::FromRow)]
struct Policy {
    epoch: i64,
    configuration: Option<String>,
    applied_seconds: Option<i64>,
    applied_nanos: Option<i32>,
}

impl Policy {
    fn decode(self) -> Result<Saved, sqlx::Error> {
        let ((configuration, archives), applied) = match self.configuration {
            None => (Default::default(), None),
            Some(text) => {
                let at = self
                    .applied_seconds
                    .zip(self.applied_nanos)
                    .and_then(|(s, n)| DateTime::from_timestamp(s, n.try_into().ok()?))
                    .ok_or_else(|| sqlx::Error::Decode("invalid capture policy time".into()))?;
                (codec::decode(&text)?, Some(at))
            }
        };
        Ok(Saved {
            epoch: Epoch(self.epoch),
            configuration,
            archives,
            applied,
        })
    }
}

type Edit<'a> = (&'a Configuration, &'a [SavedRule], DateTime<Utc>);

async fn claim(
    tx: &mut Transaction,
    expected: Epoch,
    edit: Option<Edit<'_>>,
) -> Result<Epoch, Error> {
    let next = expected.0.checked_add(1).ok_or(WriteError::Unavailable)?;
    let mut update = Query::update();
    update
        .table(POLICY)
        .value("epoch", next)
        .and_where(Expr::col("singleton").eq(1))
        .and_where(Expr::col("epoch").eq(expected.0));
    if let Some((config, archives, at)) = edit {
        update
            .value("configuration", codec::encode(config, archives)?)
            .value("applied_seconds", at.timestamp())
            .value("applied_nanos", i64::from(at.timestamp_subsec_nanos()));
    }
    let changed = with_backend!(tx, |conn, builder| { execute!(*conn, builder, update) });
    if changed != 1 {
        return Err(WriteError::Conflict.into());
    }
    Ok(Epoch(next))
}

pub(super) async fn load(tx: &mut Transaction, lock: bool) -> Result<Saved, Failure> {
    let mut query = Query::select()
        .columns(["epoch", "configuration", "applied_seconds", "applied_nanos"])
        .from(POLICY)
        .and_where(Expr::col("singleton").eq(1))
        .take();
    if lock && matches!(tx, Transaction::Postgres(_)) {
        query.lock_exclusive();
    }
    let row: Policy = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_one)
    });
    Ok(row.decode()?)
}

async fn confirmed(
    tx: &mut Transaction,
    input: Observation,
    binding: GraphBinding,
) -> Result<bool, Error> {
    let source = write::lock_generation(tx, input.series).await?;
    Ok(source.is_some_and(|s| s.active)
        && binding.series == input.series
        && retention::registered(tx, binding).await?
        && write::retry(tx, input).await?.is_some())
}

impl Store {
    pub(crate) async fn policy(&self) -> Result<Saved, Failure> {
        let mut tx = self.begin(Mode::Read).await?;
        let saved = load(&mut tx, false).await?;
        tx.commit().await?;
        Ok(saved)
    }

    /// Serialize with the possibly still-running commit. Only an exact
    /// immutable receipt at the very next epoch can advance a live sampler.
    pub(crate) async fn recover(
        &self,
        expected: Epoch,
        pending: Pending,
        binding: Option<GraphBinding>,
    ) -> Result<Recovery, Error> {
        let mut tx = self.begin(Mode::Write).await?;
        let saved = load(&mut tx, true).await?;
        if saved.epoch.0 < expected.0 {
            return Err(WriteError::IdentityUnverifiable.into());
        }
        if saved.epoch == expected {
            return Ok(Recovery::RolledBack);
        }
        if let (Pending::Receipt(input), Some(binding)) = (pending, binding)
            && expected.0.checked_add(1) == Some(saved.epoch.0)
            && confirmed(&mut tx, input, binding).await?
        {
            return Ok(Recovery::Recorded(saved.epoch, input));
        }
        // Lost control reply or a different writer: never transplant live
        // grants onto unverified settings. Require a fresh registration.
        Ok(Recovery::Reload(Box::new(saved)))
    }

    pub(crate) async fn stage_control(
        &self,
        expected: Epoch,
        edit: Option<Edit<'_>>,
        windows: &[Window],
    ) -> Result<Staged, Error> {
        let mut tx = self.begin(Mode::Write).await?;
        let next = claim(&mut tx, expected, edit).await?;
        for window in windows {
            write::lock_source(&mut tx, window.series).await?;
            for &binding in &window.registrations {
                retention::register(&mut tx, binding).await?;
            }
            coverage::record(&mut tx, window).await?;
        }
        Ok(Staged { tx, next })
    }

    pub(crate) async fn control(
        &self,
        expected: Epoch,
        windows: &[Window],
        pending: &mut Option<Pending>,
    ) -> Result<Epoch, WriteError> {
        self.stage_control(expected, None, windows)
            .await?
            .finish(pending)
            .await
    }

    pub(crate) async fn capture(
        &self,
        expected: Epoch,
        input: Observation,
        selected: &Selection,
        pending: &mut Option<Pending>,
    ) -> Result<(Epoch, Receipt), Error> {
        let mut tx = self.begin(Mode::Write).await?;
        let next = claim(&mut tx, expected, None).await?;
        write::lock_source(&mut tx, input.series).await?;
        if write::retry(&mut tx, input).await?.is_some() {
            return Ok((expected, Receipt::Duplicate));
        }
        if !selected.iter().any(|p| *p != Purpose::PreEvent) {
            // Drop this transaction, including the provisional epoch. Neither
            // skipped evidence nor the volatile ring belongs in the journal.
            return Ok((expected, Receipt::Transient));
        }
        write::append(&mut tx, input, selected).await?;
        commit(tx, pending, Pending::Receipt(input)).await?;
        Ok((next, Receipt::Committed))
    }
}

async fn commit(
    tx: Transaction,
    pending: &mut Option<Pending>,
    change: Pending,
) -> Result<(), Error> {
    *pending = Some(change);
    #[cfg(test)]
    if let Ok(committed) = tests::LOST_REPLY.try_with(|value| *value) {
        if committed {
            tx.commit().await?;
        }
        return Err(sqlx::Error::Protocol("lost commit reply".into()).into());
    }
    tx.commit().await?;
    *pending = None;
    Ok(())
}
