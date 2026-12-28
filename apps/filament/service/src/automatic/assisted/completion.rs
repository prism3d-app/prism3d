use crate::database::{Engine, Transaction, query_tx};
use sea_query::{CaseStatement, CommonTableExpression, Expr, ExprTrait, Func, Order, Query};
use uuid::Uuid;

use super::super::{Span, Time, history};

pub(super) async fn complete(
    db: &mut Transaction<'_>,
    place: Uuid,
    id: Uuid,
    end: Time,
    detected: bool,
) -> sqlx::Result<()> {
    let spans = take_spans(db, id, end).await?;
    save_finish(db, id, end, detected, spans.is_empty()).await?;
    history::replace(db, id, place, &spans).await
}

async fn save_finish(
    db: &mut Transaction<'_>,
    id: Uuid,
    end: Time,
    detected: bool,
    unassigned: bool,
) -> sqlx::Result<()> {
    let samples = Query::delete()
        .from_table("assisted_temperatures")
        .and_where(Expr::col("session_id").eq(id))
        .take();
    let mut update = Query::update();
    let mut peak = Query::select();
    let engine = db.engine();
    match engine {
        Engine::Postgres => {
            let mut samples = samples.clone();
            samples.returning(Query::returning().columns(["celsius", "observed_at"]));
            update.with_cte(
                CommonTableExpression::new()
                    .table_name("samples")
                    .query(samples)
                    .to_owned(),
            );
            peak.from("samples");
        }
        Engine::Sqlite => {
            // BEGIN IMMEDIATE excludes new temperature samples until after the
            // session is finished and its samples have been deleted.
            peak.from("assisted_temperatures")
                .and_where(Expr::col("session_id").eq(id));
        }
    }
    peak.expr(Func::max(Expr::col("celsius")))
        .and_where(Expr::col("observed_at").lte(end));
    let temperature = CaseStatement::new()
        .case(Expr::col("ordered_start_submicro").is_null(), peak)
        .finally(channel_peak(db, id, end).await?);
    update
        .table("dryer_sessions")
        .value("active", false)
        .value("revision", Uuid::new_v4())
        .value("ended_at", end)
        .value("detected_end", detected.then_some(end))
        .value("peak_temperature_celsius", temperature)
        .value("reason", unassigned.then_some("unassigned"))
        .and_where(Expr::col("id").eq(id));
    query_tx!(db, update, query_with, execute)?;
    if engine == Engine::Sqlite {
        query_tx!(db, samples, query_with, execute)?;
    }
    Ok(())
}

/// Keep only the witness to the measured peak, including through later
/// participation corrections. Standby confirmation or a backdated finish
/// can put the actual end before the last (or hottest) observation.
async fn channel_peak(db: &mut Transaction<'_>, id: Uuid, end: Time) -> sqlx::Result<Option<f64>> {
    let session = Expr::col("session_id").eq(id);
    let seconds = Expr::col("observed_seconds");
    let nanos = Expr::col("observed_nanos");
    let before_end = seconds.clone().lt(end.timestamp()).or(seconds
        .eq(end.timestamp())
        .and(nanos.lt(i64::from(end.timestamp_subsec_nanos()))));
    let winner: Option<(Uuid, Uuid, f64)> = query_tx!(
        db,
        Query::select()
            .columns(["revision", "observation_id", "celsius"])
            .from("assisted_channel_temperatures")
            .and_where(session.clone())
            .and_where(before_end)
            .order_by("celsius", Order::Desc)
            .order_by("observed_seconds", Order::Asc)
            .order_by("observed_nanos", Order::Asc)
            .order_by("observation_id", Order::Asc)
            .limit(1),
        query_as_with,
        fetch_optional
    )?;
    let mut prune = Query::delete();
    prune
        .from_table("assisted_channel_temperatures")
        .and_where(session);
    let peak = winner.map(|(revision, observation, celsius)| {
        prune.and_where(
            Expr::col("revision")
                .ne(revision)
                .or(Expr::col("observation_id").ne(observation)),
        );
        celsius
    });
    query_tx!(db, prune, query_with, execute)?;
    Ok(peak)
}

async fn take_spans(db: &mut Transaction<'_>, id: Uuid, end: Time) -> sqlx::Result<Vec<Span>> {
    let visits: Vec<(Uuid, Time, Option<Time>)> = query_tx!(
        db,
        Query::delete()
            .from_table("assisted_visits")
            .and_where(Expr::col("session_id").eq(id))
            .returning(Query::returning().columns(["spool_id", "arrived_at", "left_at"])),
        query_as_with,
        fetch_all
    )?;
    Ok(visits
        .into_iter()
        .filter_map(|(spool_id, started_at, left_at)| {
            let ended_at = left_at.map_or(end, |left| std::cmp::min(left, end));
            (started_at < ended_at).then_some(Span {
                spool_id,
                started_at,
                ended_at,
            })
        })
        .collect())
}
