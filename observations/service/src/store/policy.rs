//! Control changes and capture admissions share a single optimistic fence.
//! A stale or cancelled writer cannot apply old in-memory sampling progress.

mod codec;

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
    capture::{Receipt, Selection},
};

#[derive(Clone, Copy)]
pub(crate) struct Epoch(i64);

pub(crate) struct Saved {
    pub epoch: Epoch,
    pub configuration: Configuration,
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
        let (configuration, applied) = match self.configuration {
            None => (Configuration::default(), None),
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
            applied,
        })
    }
}

async fn claim(
    tx: &mut Transaction,
    expected: Epoch,
    edit: Option<(&Configuration, DateTime<Utc>)>,
) -> Result<Epoch, Error> {
    let next = expected.0.checked_add(1).ok_or(WriteError::Unavailable)?;
    let mut update = Query::update();
    update
        .table(POLICY)
        .value("epoch", next)
        .and_where(Expr::col("singleton").eq(1))
        .and_where(Expr::col("epoch").eq(expected.0));
    if let Some((config, at)) = edit {
        update
            .value("configuration", codec::encode(config)?)
            .value("applied_seconds", at.timestamp())
            .value("applied_nanos", i64::from(at.timestamp_subsec_nanos()));
    }
    let changed = with_backend!(tx, |conn, builder| { execute!(*conn, builder, update) });
    if changed != 1 {
        return Err(WriteError::Conflict.into());
    }
    Ok(Epoch(next))
}

impl Store {
    pub(crate) async fn policy(&self) -> Result<Saved, Failure> {
        let query = Query::select()
            .columns(["epoch", "configuration", "applied_seconds", "applied_nanos"])
            .from(POLICY)
            .and_where(Expr::col("singleton").eq(1))
            .take();
        let mut tx = self.begin(Mode::Read).await?;
        let row: Policy = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, query, fetch_one)
        });
        tx.commit().await?;
        Ok(row.decode()?)
    }

    pub(crate) async fn control(
        &self,
        expected: Epoch,
        edit: Option<(&Configuration, DateTime<Utc>)>,
        windows: &[Window],
    ) -> Result<Epoch, Error> {
        let mut tx = self.begin(Mode::Write).await?;
        let next = claim(&mut tx, expected, edit).await?;
        for window in windows {
            write::lock_source(&mut tx, window.series).await?;
            for &binding in &window.registrations {
                retention::register(&mut tx, binding).await?;
            }
            coverage::record(&mut tx, window).await?;
        }
        tx.commit().await?;
        Ok(next)
    }

    pub(crate) async fn capture(
        &self,
        expected: Epoch,
        input: Observation,
        selected: &Selection,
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
        tx.commit().await?;
        Ok((next, Receipt::Committed))
    }
}
