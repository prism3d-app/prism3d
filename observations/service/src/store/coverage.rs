//! Ordered control boundaries. Disabled spans are not sensor outages and
//! must survive even when no input was submitted during the entire span.

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::{
    capture_v1::Purpose,
    measurements_v1::{BindingScope, CoverageGap, GapReason, Series, TimeRange, WriteError},
};
use sea_query::{Expr, ExprTrait, InsertStatement, OnConflict, Order, Query, SelectStatement};
use uuid::Uuid;

use super::{
    Failure, Transaction, WINDOWS, capability, policy::Window, read, series_rows, write::Error,
};
use crate::capture::Selection;

const KEY: [&str; 7] = [
    "source",
    "generation",
    "device",
    "capability",
    "channel",
    "observed_seconds",
    "nanos",
];
const FLAGS: [&str; 4] = ["graph", "detector", "archive", "pre_event"];

fn ordered(series: Series, order: Order) -> SelectStatement {
    series_rows(WINDOWS, series)
        .order_by("observed_seconds", order.clone())
        .order_by("nanos", order)
        .take()
}

fn timestamp() -> Expr {
    Expr::tuple([Expr::col("observed_seconds"), Expr::col("nanos")])
}

pub(super) async fn record(tx: &mut Transaction, window: &Window) -> Result<(), Error> {
    let s = window.series;
    let latest = ordered(s, Order::Desc)
        .columns([
            "observed_seconds",
            "nanos",
            "graph",
            "detector",
            "archive",
            "pre_event",
        ])
        .limit(1)
        .take();
    let prior = read::samples(s)
        .columns(["observed_seconds", "nanos"])
        .order_by("observed_seconds", Order::Desc)
        .order_by("nanos", Order::Desc)
        .limit(1)
        .take();
    with_backend!(tx, |conn, builder| {
        let previous: Option<Boundary> = fetch!(*conn, builder, latest, fetch_optional);
        let accepted: Option<(i64, i32)> = fetch!(*conn, builder, prior, fetch_optional);
        if let Some(interruption) = interruption(window, previous, accepted)? {
            execute!(*conn, builder, interruption);
        }
        let graph = Some(window.enabled.contains(&Purpose::History));
        execute!(
            *conn,
            builder,
            boundary(s, window.at, graph, &window.enabled)
        );
    });
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Boundary {
    observed_seconds: i64,
    nanos: i32,
    graph: Option<bool>,
    detector: bool,
    archive: bool,
    pre_event: bool,
}

// Never rewrite a selected instant, even after reopening. Without a live
// sampler the last control and last receipt are the only proven bounds.
fn interruption(
    window: &Window,
    previous: Option<Boundary>,
    accepted: Option<(i64, i32)>,
) -> Result<Option<InsertStatement>, Error> {
    let accepted = accepted.map(|(s, n)| instant(s, n)).transpose()?;
    if accepted.is_some_and(|last| last >= window.at) {
        return Err(WriteError::Conflict.into());
    }
    let Some(previous) = previous else {
        return Ok(None);
    };
    let control = instant(previous.observed_seconds, previous.nanos)?;
    if control > window.at {
        return Err(WriteError::Conflict.into());
    }
    let active =
        previous.graph == Some(true) || previous.detector || previous.archive || previous.pre_event;
    if !window.resume || !active {
        return Ok(None);
    }
    let since = accepted
        .and_then(|last| last.checked_add_signed(TimeDelta::nanoseconds(1)))
        .map_or(control, |next| std::cmp::max(next, control));
    // Explicitly disabled graph capture stays disabled, not unknown.
    let graph = previous.graph.filter(|enabled| !enabled);
    Ok((since < window.at).then(|| boundary(window.series, since, graph, &Selection::new())))
}

fn boundary(
    s: Series,
    at: DateTime<Utc>,
    graph: Option<bool>,
    enabled: &Selection,
) -> InsertStatement {
    Query::insert()
        .into_table(WINDOWS)
        .columns(KEY.into_iter().chain(FLAGS))
        .values_panic([
            Uuid::from(s.source).into(),
            Uuid::from(s.generation).into(),
            Uuid::from(s.device).into(),
            capability(s.capability).into(),
            Uuid::from(s.channel).into(),
            at.timestamp().into(),
            i64::from(at.timestamp_subsec_nanos()).into(),
            graph.into(),
            enabled.contains(&Purpose::Detector).into(),
            enabled.contains(&Purpose::Archive).into(),
            enabled.contains(&Purpose::PreEvent).into(),
        ])
        .on_conflict(OnConflict::columns(KEY).update_columns(FLAGS).to_owned())
        .take()
}

async fn initial(
    tx: &mut Transaction,
    series: Series,
    at: DateTime<Utc>,
    purpose: &'static str,
) -> Result<Option<bool>, Failure> {
    let prior = ordered(series, Order::Desc)
        .column(purpose)
        .and_where(timestamp().lte(read::at(at)))
        .limit(1)
        .take();
    let value: Option<(Option<bool>,)> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, prior, fetch_optional)
    });
    // Only graph and detector used the journal before policy registration.
    let legacy = matches!(purpose, "graph" | "detector");
    Ok(value.map_or(Some(legacy), |(enabled,)| enabled))
}

fn changes(scope: BindingScope) -> SelectStatement {
    read::in_interval(ordered(scope.series, Order::Asc), scope.from, scope.until)
        .and_where(timestamp().gt(read::at(scope.from)))
        .take()
}

pub(super) async fn detector_gap(
    tx: &mut Transaction,
    scope: BindingScope,
) -> Result<bool, Failure> {
    if initial(tx, scope.series, scope.from, "detector").await? != Some(true) {
        return Ok(true);
    }
    let disabled = changes(scope)
        .column("observed_seconds")
        .and_where(Expr::col("detector").eq(false))
        .limit(1)
        .take();
    let gap: Option<(i64,)> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, disabled, fetch_optional)
    });
    Ok(gap.is_some())
}

pub(super) struct Graph {
    pub gaps: Vec<CoverageGap>,
    pub lookback: DateTime<Utc>,
}

pub(super) async fn graph(
    tx: &mut Transaction,
    scope: BindingScope,
    range: TimeRange,
) -> Result<Option<Graph>, Failure> {
    let Some(gaps) = intervals(tx, scope, range, "graph").await? else {
        return Ok(None);
    };
    // An outage before disabled capture must not bleed into the next window.
    let lookback = lookback(tx, scope, std::cmp::max(range.start(), scope.from)).await?;
    Ok(Some(Graph { gaps, lookback }))
}

pub(super) async fn intervals(
    tx: &mut Transaction,
    scope: BindingScope,
    range: TimeRange,
    purpose: &'static str,
) -> Result<Option<Vec<CoverageGap>>, Failure> {
    let from = std::cmp::max(range.start(), scope.from);
    let mut gaps = Vec::new();
    if let Some(over) = TimeRange::new(range.start(), scope.from) {
        gaps.push(CoverageGap {
            over,
            reason: GapReason::Expired,
        });
    }
    let mut gap = reason(initial(tx, scope.series, from, purpose).await?);
    let mut start = from;
    let bound = u64::from(super::read::MAX_GRAPH_INPUTS);
    let query = changes(BindingScope {
        from,
        until: Some(range.end()),
        ..scope
    })
    .columns(["observed_seconds", "nanos", purpose])
    .limit(bound + 1)
    .take();
    let rows: Vec<(i64, i32, Option<bool>)> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_all)
    });
    if rows.len() > usize::try_from(bound).unwrap_or(usize::MAX) {
        return Ok(None);
    }
    for (s, n, enabled) in rows {
        let at = instant(s, n)?;
        let next = reason(enabled);
        if gap != next {
            uncovered(&mut gaps, start, at, gap);
            start = at;
            gap = next;
        }
    }
    uncovered(&mut gaps, start, range.end(), gap);
    Ok(Some(gaps))
}

fn reason(enabled: Option<bool>) -> Option<GapReason> {
    match enabled {
        Some(true) => None,
        Some(false) => Some(GapReason::NotCaptured),
        None => Some(GapReason::Unknown),
    }
}

fn uncovered(
    gaps: &mut Vec<CoverageGap>,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    reason: Option<GapReason>,
) {
    if let (Some(over), Some(reason)) = (TimeRange::new(start, end), reason) {
        gaps.push(CoverageGap { over, reason });
    }
}

fn instant(seconds: i64, nanos: i32) -> Result<DateTime<Utc>, sqlx::Error> {
    u32::try_from(nanos)
        .ok()
        .and_then(|n| DateTime::from_timestamp(seconds, n))
        .ok_or_else(|| sqlx::Error::Decode("invalid capture boundary".into()))
}

async fn lookback(
    tx: &mut Transaction,
    scope: BindingScope,
    from: DateTime<Utc>,
) -> Result<DateTime<Utc>, Failure> {
    let prior = ordered(scope.series, Order::Desc)
        .columns(["observed_seconds", "nanos"])
        .and_where(
            Expr::col("graph")
                .eq(false)
                .or(Expr::col("graph").is_null()),
        )
        .and_where(timestamp().lte(read::at(from)))
        .and_where(timestamp().gte(read::at(scope.from)))
        .limit(1)
        .take();
    let row: Option<(i64, i32)> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, prior, fetch_optional)
    });
    Ok(match row {
        Some((s, n)) => instant(s, n)?,
        None => scope.from,
    })
}
