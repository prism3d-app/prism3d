use prism3d_contracts::observations::capture_v1::Purpose;
use prism3d_contracts::observations::measurements_v1::{
    Observation, Series, SourceGeneration, SourceId, WriteError, WriteOutcome,
};
use sea_query::{Expr, ExprTrait, InsertStatement, OnConflict, Query, Returning, UpdateStatement};
use uuid::Uuid;

use super::{
    Journal, Mode, SERIES, SOURCES, Store, Transaction, WINDOWS, capability, record, series_rows,
    totals,
};
use crate::capture::Selection;

#[derive(Debug, thiserror::Error)]
pub(crate) enum Error<R = WriteError> {
    #[error(transparent)]
    Admission(#[from] super::Failure),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Refused(R),
}

impl<R> Error<R> {
    pub(super) fn reason(self, unavailable: R) -> R {
        match self {
            Self::Refused(reason) => reason,
            Self::Admission(error) => {
                tracing::warn!(%error, "Observations write admission failed");
                unavailable
            }
            Self::Database(error) => {
                tracing::warn!(%error, "Observations write failed");
                unavailable
            }
        }
    }
}

impl From<WriteError> for Error {
    fn from(reason: WriteError) -> Self {
        Self::Refused(reason)
    }
}

impl From<Error> for WriteError {
    fn from(error: Error) -> Self {
        error.reason(Self::Unavailable)
    }
}

// Both replacement and submission take the same database write lock. In
// particular it survives cancellation of the submitting future during COMMIT.
pub(super) fn fence(
    source: SourceId,
    generation: SourceGeneration,
    active: bool,
) -> UpdateStatement {
    Query::update()
        .table(SOURCES)
        .value("active", active)
        .and_where(Expr::col("source").eq(Uuid::from(source)))
        .and_where(Expr::col("generation").eq(Uuid::from(generation)))
        .and_where(Expr::col("active").eq(true))
        .take()
}

fn advance(series: Series) -> InsertStatement {
    Query::insert()
        .into_table(SERIES)
        .columns([
            "id",
            "source",
            "generation",
            "device",
            "capability",
            "channel",
            "tail",
        ])
        .values_panic([
            Uuid::new_v4().into(),
            Uuid::from(series.source).into(),
            Uuid::from(series.generation).into(),
            Uuid::from(series.device).into(),
            capability(series.capability).into(),
            Uuid::from(series.channel).into(),
            1_i64.into(),
        ])
        .on_conflict(
            OnConflict::columns(["source", "generation", "device", "capability", "channel"])
                .value("tail", Expr::col((SERIES, "tail")).add(1_i64))
                .to_owned(),
        )
        .returning(Returning::new().columns(["id", "tail"]))
        .take()
}

impl Store {
    pub(crate) async fn activate(
        &self,
        source: SourceId,
        previous: Option<SourceGeneration>,
        next: SourceGeneration,
    ) -> Result<(), Error> {
        let add = Query::insert()
            .into_table(SOURCES)
            .columns(["source", "generation", "active", "tracks_bindings"])
            .values_panic([
                Uuid::from(source).into(),
                Uuid::from(next).into(),
                true.into(),
                true.into(),
            ])
            .on_conflict(OnConflict::new().do_nothing().to_owned())
            .take();
        with_backend!(self.begin(Mode::Write).await?, |mut tx, builder| {
            if let Some(old) = previous
                && execute!(tx, builder, fence(source, old, false)) != 1
            {
                return Err(WriteError::StaleSource.into());
            }
            if execute!(tx, builder, add) != 1 {
                return Err(WriteError::StaleSource.into());
            }
            tx.commit().await?;
        });
        Ok(())
    }

    pub(crate) async fn submit(&self, input: Observation) -> Result<WriteOutcome, Error> {
        let s = input.series;
        let mut tx = self.begin(Mode::Write).await?;
        lock_source(&mut tx, s).await?;
        if let Some(outcome) = retry(&mut tx, input).await? {
            return Ok(outcome);
        }
        // Once policy owns a series, a previously issued unrestricted
        // producer cannot bypass it, even while all destinations are off.
        let query = series_rows(WINDOWS, s)
            .column("observed_seconds")
            .limit(1)
            .take();
        let managed: Option<(i64,)> = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, query, fetch_optional)
        });
        if managed.is_some() {
            return Err(WriteError::Forbidden.into());
        }
        let purposes = Selection::from([Purpose::History, Purpose::Detector]);
        append(&mut tx, input, &purposes).await?;
        tx.commit().await?;
        Ok(WriteOutcome::Committed)
    }
}

pub(super) async fn lock_source(tx: &mut Transaction, series: Series) -> Result<(), Error> {
    let lock = fence(series.source, series.generation, true);
    let count = with_backend!(tx, |conn, builder| { execute!(*conn, builder, lock) });
    if count != 1 {
        return Err(WriteError::StaleSource.into());
    }
    Ok(())
}

#[derive(sqlx::FromRow)]
pub(super) struct Generation {
    pub active: bool,
    pub tracks_bindings: bool,
}

// Serialize graph maintenance on the same row as producer admission and
// replacement. A missing row is not evidence that the generation was retired.
pub(super) async fn lock_generation(
    tx: &mut Transaction,
    series: Series,
) -> Result<Option<Generation>, Error> {
    let mut query = Query::select();
    query
        .columns(["active", "tracks_bindings"])
        .from(SOURCES)
        .and_where(Expr::col("source").eq(Uuid::from(series.source)))
        .and_where(Expr::col("generation").eq(Uuid::from(series.generation)));
    if matches!(tx, Transaction::Postgres(_)) {
        query.lock_exclusive();
    }
    Ok(with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_optional)
    }))
}

// Check the receipt before sampling. A duplicate must neither advance a
// sampler nor acquire new destinations after a policy edit.
pub(super) async fn retry(
    tx: &mut Transaction,
    input: Observation,
) -> Result<Option<WriteOutcome>, Error> {
    let prior = super::read::samples(input.series)
        .columns(record::EVIDENCE)
        .and_where(Expr::col("observation_id").eq(Uuid::from(input.id)))
        .take();
    let saved: Option<record::Record> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, prior, fetch_optional)
    });
    let Some(saved) = saved else { return Ok(None) };
    // Numeric equality alone would acknowledge a different signed zero.
    if !saved.agrees_with_signs(input) {
        return Err(WriteError::Conflict.into());
    }
    let committed = saved
        .decode(input.series)
        .ok_or(WriteError::IdentityUnverifiable)?;
    Ok(Some(input.check_retry(committed)?))
}

pub(super) async fn append(
    tx: &mut Transaction,
    input: Observation,
    purposes: &Selection,
) -> Result<(), Error> {
    with_backend!(tx, |conn, builder| {
        let (id, position): (Uuid, i64) = fetch!(*conn, builder, advance(input.series), fetch_one);
        // The source lock is still held and advance reserved one position.
        // A missing ID is not proof of novelty if the old prefix has holes.
        let journal: Journal = fetch!(*conn, builder, totals(input.series), fetch_one);
        if !journal.complete_through(position - 1) {
            return Err(WriteError::IdentityUnverifiable.into());
        }
        execute!(
            *conn,
            builder,
            record::insert(id, position, input, purposes)
        );
    });
    Ok(())
}
