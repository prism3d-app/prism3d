use std::num::NonZeroU32;

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{
    BindingScope, CommittedInput, CoverageGap, Cursor, GapReason, Observation, ReadError,
    ReplayError, ReplayPage, ReplayWindow, Series, SourceGeneration, SourceId, TimeRange, VERSION,
};
use sea_query::{Expr, ExprTrait, Order, Query, SelectStatement};
use sqlx::{FromRow, postgres::PgRow, sqlite::SqliteRow};
use uuid::Uuid;

use super::{
    Failure, Journal, Mode, SAMPLES, SOURCES, Store, Transaction, coverage, policy,
    record::{EVIDENCE, Record},
    retention, series_row,
};
use crate::{GraphPolicy, MAX_ROWS, TieredHistory, capture::retention::configured, tiers::Ages};

mod point;

struct Snapshot {
    tx: Transaction,
    tail: i64,
    floor: i64,
    series_floor: i64,
}

fn detector(scope: BindingScope) -> SelectStatement {
    scoped(scope)
        .and_where(Expr::col("detector").eq(true))
        .take()
}

fn replay_error(error: Failure) -> ReplayError {
    match error {
        Failure::Diverged => ReplayError::DifferentHistory,
        Failure::Database(_) => unavailable(error).into(),
    }
}

// Fit a week at one reading per minute (10,080) with room for changes
// and outages. Bound the indexed read independently of the display budget.
pub(super) const MAX_GRAPH_INPUTS: u32 = 16_384;

pub(super) fn at(time: DateTime<Utc>) -> Expr {
    Expr::tuple([
        Expr::val(time.timestamp()),
        Expr::val(i64::from(time.timestamp_subsec_nanos())),
    ])
}

fn scoped(scope: BindingScope) -> SelectStatement {
    in_interval(samples(scope.series), scope.from, scope.until)
}

pub(super) fn samples(series: Series) -> SelectStatement {
    // The series key is unique. Scalar equality lets the time index supply
    // the requested order without sorting an unbounded set of series.
    Query::select()
        .from(SAMPLES)
        .and_where(Expr::col("series_id").eq(series_row(series).column("id").take()))
        .take()
}

pub(super) fn in_interval(
    mut rows: SelectStatement,
    from: DateTime<Utc>,
    until: Option<DateTime<Utc>>,
) -> SelectStatement {
    let timestamp = || Expr::tuple([Expr::col("observed_seconds"), Expr::col("nanos")]);
    rows.and_where(timestamp().gte(at(from)));
    if let Some(end) = until {
        rows.and_where(timestamp().lt(at(end)));
    }
    rows
}

fn visible_counts(mut rows: SelectStatement, floor: i64) -> SelectStatement {
    rows.expr(Expr::col("position").count())
        .expr(
            Expr::case(Expr::col("position").lte(floor), 1)
                .finally(Option::<i32>::None)
                .count(),
        )
        .take()
}

fn unavailable(error: Failure) -> ReadError {
    tracing::warn!(%error, "Observations read failed");
    ReadError::Unavailable
}

fn ordered(scope: BindingScope, order: Order, limit: u64) -> SelectStatement {
    scoped(scope)
        .and_where(Expr::col("graph").eq(true))
        .order_by("observed_seconds", order.clone())
        .order_by("nanos", order.clone())
        .order_by("position", order)
        .limit(limit)
        .take()
}

struct GraphRows {
    gaps: Vec<CoverageGap>,
    starts_unavailable: bool,
    records: Vec<Record>,
    policy: Option<GraphPolicy>,
}

impl Store {
    async fn registration(&self, source: SourceId) -> Result<Option<(Uuid,)>, Failure> {
        let query = Query::select()
            .column("generation")
            .from(SOURCES)
            .and_where(Expr::col("source").eq(Uuid::from(source)))
            .and_where(Expr::col("active").eq(true))
            .take();
        with_backend!(self.begin(Mode::Read).await?, |mut tx, builder| {
            let row = fetch!(tx, builder, query, fetch_optional);
            tx.commit().await?;
            Ok(row)
        })
    }

    pub(crate) async fn active_generation(
        &self,
        source: SourceId,
    ) -> Result<Option<SourceGeneration>, ReadError> {
        let active = self.registration(source).await.map_err(unavailable)?;
        Ok(active.map(|(generation,)| generation.into()))
    }

    async fn last(&self, scope: BindingScope) -> Result<Option<Record>, Failure> {
        let mut tx = self.begin(Mode::Read).await?;
        let Some(scope) = retention::retained(&mut tx, scope).await? else {
            return Ok(None);
        };
        let query = ordered(scope, Order::Desc, 1).columns(EVIDENCE).take();
        with_backend!(tx, |mut tx, builder| {
            let row = fetch!(tx, builder, query, fetch_optional);
            tx.commit().await?;
            Ok(row)
        })
    }

    pub(crate) async fn latest(
        &self,
        scope: BindingScope,
    ) -> Result<Option<Observation>, ReadError> {
        self.last(scope)
            .await
            .map_err(unavailable)?
            .map(|row| row.decode(scope.series).ok_or(ReadError::Unavailable))
            .transpose()
    }

    async fn graph(
        &self,
        scope: BindingScope,
        range: TimeRange,
    ) -> Result<Option<GraphRows>, Failure> {
        let mut tx = self.begin(Mode::Read).await?;
        let retained = retention::retained(&mut tx, scope).await?;
        let Some(scope) = retained.filter(|s| s.from < range.end()) else {
            let gap = CoverageGap {
                over: range,
                reason: GapReason::Expired,
            };
            return Ok(Some(GraphRows {
                gaps: vec![gap],
                starts_unavailable: false,
                records: Vec::new(),
                policy: None,
            }));
        };
        let Some(coverage) = coverage::graph(&mut tx, scope, range).await? else {
            return Ok(None);
        };
        // Never mix a pre-edit policy with post-edit rows, or wait for
        // the sampler while a caller is holding a history grant.
        let saved = policy::load(&mut tx, false).await?;
        let policy = configured(&saved.configuration, scope.series).cloned();
        // A range can start during an outage. Look back only within this
        // binding, in the same snapshot, and never return the predecessor.
        let before = BindingScope {
            from: coverage.lookback,
            until: Some(range.start()),
            ..scope
        };
        let within = BindingScope {
            from: std::cmp::max(range.start(), scope.from),
            until: Some(range.end()),
            ..scope
        };
        let prior = ordered(before, Order::Desc, 1).column("quality").take();
        let query = ordered(within, Order::Asc, u64::from(MAX_GRAPH_INPUTS) + 1)
            .columns(EVIDENCE)
            .take();
        with_backend!(tx, |mut tx, builder| {
            let state: Option<(String,)> = fetch!(tx, builder, prior, fetch_optional);
            let rows = fetch!(tx, builder, query, fetch_all);
            tx.commit().await?;
            Ok(Some(GraphRows {
                gaps: coverage.gaps,
                starts_unavailable: state.is_some_and(|(q,)| q == "unavailable"),
                records: rows,
                policy,
            }))
        })
    }

    pub(crate) async fn range(
        &self,
        scope: BindingScope,
        range: TimeRange,
        budget: NonZeroU32,
        ages: Option<Ages<'_>>,
    ) -> Result<TieredHistory, ReadError> {
        let GraphRows {
            gaps,
            starts_unavailable,
            records,
            policy,
        } = self
            .graph(scope, range)
            .await
            .map_err(unavailable)?
            .ok_or(ReadError::PointBudget)?;
        // The extra row is a refusal sentinel, never a truncated summary.
        if records.len() > usize::try_from(MAX_GRAPH_INPUTS).unwrap_or(usize::MAX) {
            return Err(ReadError::PointBudget);
        }
        let rows = records
            .into_iter()
            .map(|r| r.decode(scope.series).ok_or(ReadError::Unavailable))
            .collect::<Result<_, _>>()?;
        let ages = policy
            .as_ref()
            .map(|policy| Ages {
                policy,
                now: ages.map_or_else(Utc::now, |a| a.now),
            })
            .or(ages);
        crate::history::project(
            rows,
            range,
            budget.min(MAX_ROWS),
            starts_unavailable,
            gaps,
            ages,
        )
    }

    // The immutable journal retains receipts even after replay expiry. Verify
    // the internal sequence before projecting positions visible to this grant.
    async fn replay_snapshot(
        &self,
        totals: SelectStatement,
        scoped: &SelectStatement,
        detector: Option<BindingScope>,
    ) -> Result<Option<Snapshot>, Failure> {
        let mut tx = self.begin(Mode::Read).await?;
        if let Some(scope) = detector
            && coverage::detector_gap(&mut tx, scope).await?
        {
            return Ok(None);
        }
        let counts: Journal = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, totals, fetch_one)
        });
        if !counts.complete_through(counts.tail) {
            return Ok(None);
        }
        let visible = visible_counts(scoped.clone(), counts.floor);
        let (tail, floor) = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, visible, fetch_one)
        });
        Ok(Some(Snapshot {
            tx,
            tail,
            floor,
            series_floor: counts.floor,
        }))
    }

    pub(super) async fn page<T>(
        &self,
        totals: SelectStatement,
        mut scoped: SelectStatement,
        evidence: &[&'static str],
        (offset, limit): (u64, u64),
        detector: Option<BindingScope>,
    ) -> Result<Option<(i64, i64, Vec<T>)>, Failure>
    where
        T: Send + Unpin + for<'r> FromRow<'r, PgRow> + for<'r> FromRow<'r, SqliteRow>,
    {
        let Some(Snapshot {
            tx, tail, floor, ..
        }) = self.replay_snapshot(totals, &scoped, detector).await?
        else {
            return Ok(None);
        };
        with_backend!(tx, |mut tx, builder| {
            let page = scoped
                .columns(evidence.iter().copied())
                .order_by("position", Order::Asc)
                .offset(offset)
                .limit(limit)
                .take();
            let rows = fetch!(tx, builder, page, fetch_all);
            tx.commit().await?;
            Ok(Some((tail, floor, rows)))
        })
    }

    async fn detector_rows(
        &self,
        scope: BindingScope,
        offset: u64,
        limit: u64,
    ) -> Result<(ReplayWindow, Vec<Record>), ReplayError> {
        let (tail, floor, rows) = self
            .page::<Record>(
                super::totals(scope.series),
                detector(scope),
                &EVIDENCE,
                (offset, limit),
                Some(scope),
            )
            .await
            .map_err(replay_error)?
            .ok_or(ReplayError::Gap)?;
        let mut window = self.window(scope);
        window.tail = tail.unsigned_abs();
        window.floor = floor.unsigned_abs();
        Ok((window, rows))
    }

    fn window(&self, scope: BindingScope) -> ReplayWindow {
        ReplayWindow {
            scope,
            history: Uuid::from(self.history.installation).into(),
            timeline: Uuid::from(self.history.timeline).into(),
            floor: 0,
            tail: u64::MAX,
        }
    }

    // Never walk retained evidence to enable a rule. Use the very same
    // checked, binding-visible totals as replay without returning any rows.
    pub(crate) async fn detector_tail(&self, scope: BindingScope) -> Result<Cursor, ReplayError> {
        let (window, _) = self.detector_rows(scope, 0, 0).await?;
        let tail = Cursor {
            version: VERSION,
            history: window.history,
            timeline: window.timeline,
            position: window.tail,
            scope,
        };
        window.resume_after(Some(tail))?;
        Ok(tail)
    }

    pub(crate) async fn replay(
        &self,
        scope: BindingScope,
        after: Option<Cursor>,
        limit: NonZeroU32,
    ) -> Result<ReplayPage, ReplayError> {
        let start = self.window(scope).resume_after(after)?;
        if start > i64::MAX.unsigned_abs() {
            return Err(ReplayError::Ahead);
        }
        let (window, rows) = self.detector_rows(scope, start, limit.get().into()).await?;
        window.resume_after(after)?;
        let mut inputs = Vec::with_capacity(rows.len());
        for (position, row) in (start + 1..).zip(rows) {
            inputs.push(CommittedInput {
                position,
                version: VERSION,
                observation: row.decode(scope.series).ok_or(ReplayError::Gap)?,
            });
        }
        ReplayPage::checked(scope, window, after, limit, inputs)
    }
}
