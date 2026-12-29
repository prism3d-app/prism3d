use std::collections::BTreeSet;

use sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement};
use uuid::Uuid;

use crate::database::{Pool, Transaction, expressions::lock, query_pool, query_tx};
use crate::printers::hours::HoursStore;

use super::ENABLED;
use super::catalog::{self, PublishedUnit, Recommendation};
use crate::printers::maintenance::calendar::{
    TaskSpec,
    schedule::{Count, Unit},
    store::{TASKS, insert},
    today,
};

pub(in crate::printers::maintenance) const TABLE: &str = "printer_maintenance_recommendations";
pub(in crate::printers::maintenance) const SOURCE_COLUMNS: [&str; 5] =
    ["maker", "source_url", "minimum", "maximum", "unit"];
const PRINTERS: &str = "printers";
const KEY: [&str; 3] = ["printer_id", "model", "recommendation_key"];

fn linked() -> SelectStatement {
    Query::select()
        .expr(1)
        .from(TABLE)
        .inner_join(
            PRINTERS,
            Expr::col((PRINTERS, "id")).equals((TABLE, "printer_id")),
        )
        .and_where(Expr::col((TABLE, "task_id")).equals((TASKS, "id")))
        .take()
}

pub(in crate::printers::maintenance) fn current_model() -> Expr {
    Expr::exists(
        linked()
            .and_where(
                Expr::col((PRINTERS, "model"))
                    .is_null()
                    .or(Expr::col((PRINTERS, "model")).ne(Expr::col((TABLE, "model")))),
            )
            .take(),
    )
    .not()
}

pub(in crate::printers::maintenance) fn paused() -> Expr {
    Expr::exists(
        linked()
            .and_where(Expr::col((PRINTERS, ENABLED)).eq(false))
            .take(),
    )
}

pub(super) async fn set_enabled(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    enabled: bool,
) -> sqlx::Result<bool> {
    let update = Query::update()
        .table(PRINTERS)
        .value(ENABLED, enabled)
        .and_where(Expr::col("id").eq(printer))
        .and_where(Expr::col("address").is_not_null())
        .and_where(Expr::col("model").is_in(catalog::models().iter().copied()))
        .take();
    query_tx!(tx, update, query_with, execute).map(|result| result.rows_affected() == 1)
}

/// Backfill offline printers too. Never hold locks on all printers in the workshop.
pub(crate) async fn seed_existing(pool: &Pool) -> sqlx::Result<()> {
    let saved = Query::select()
        .column("id")
        .from(PRINTERS)
        .and_where(Expr::col("address").is_not_null())
        .and_where(Expr::col("model").is_in(catalog::models().iter().copied()))
        .take();
    let ids: Vec<Uuid> = query_pool!(pool, saved, query_scalar_with, fetch_all)?;
    for id in ids {
        let mut tx = pool.begin_read_committed().await?;
        let mut selected = Query::select()
            .column("model")
            .from(PRINTERS)
            .and_where(Expr::col("id").eq(id))
            .and_where(Expr::col("address").is_not_null())
            .take();
        lock(&mut selected, tx.engine(), LockType::Share);
        let model: Option<Option<String>> =
            query_tx!(&mut tx, selected, query_scalar_with, fetch_optional)?;
        if let Some(Some(model)) = model {
            seed(&mut tx, id, &model).await?;
        }
        tx.commit().await?;
    }
    Ok(())
}

/// Seed a saved printer under its registration, edit or startup transaction.
pub(in crate::printers) async fn seed(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    model: &str,
) -> sqlx::Result<()> {
    let published = catalog::for_model(model);
    if published.is_empty() {
        return Ok(());
    }
    HoursStore::lock(tx, printer).await?;
    let known = Query::select()
        .column("recommendation_key")
        .from(TABLE)
        .and_where(Expr::col("printer_id").eq(printer))
        .and_where(Expr::col("model").eq(model))
        .take();
    let known: Vec<String> = query_tx!(tx, known, query_scalar_with, fetch_all)?;
    let known: BTreeSet<_> = known.iter().map(String::as_str).collect();
    let missing: Vec<_> = published
        .iter()
        .filter(|row| !known.contains(row.key))
        .copied()
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    let reading = HoursStore::current(&mut *tx, printer).await?;
    let progress = reading.progress_seconds.unwrap_or(0);
    let date = today();
    for recommendation in missing {
        let task = Uuid::new_v4();
        insert(
            tx,
            printer,
            task,
            date,
            Some(progress),
            &spec(&recommendation),
        )
        .await?;
        connect_source(tx, printer, model, task, &recommendation).await?;
    }
    Ok(())
}

async fn connect_source(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    model: &str,
    task: Uuid,
    row: &Recommendation,
) -> sqlx::Result<()> {
    let (_, name) = unit(row.interval.unit);
    let insert = Query::insert()
        .into_table(TABLE)
        .columns(KEY.into_iter().chain(["task_id"]).chain(SOURCE_COLUMNS))
        .values_panic([
            printer.into(),
            model.into(),
            row.key.into(),
            task.into(),
            row.maker.into(),
            row.url.into(),
            row.interval.min.into(),
            row.interval.max.into(),
            name.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute).map(drop)
}

fn unit(published: PublishedUnit) -> (Option<Unit>, &'static str) {
    let calendar = match published {
        PublishedUnit::Weeks => Unit::Weeks,
        PublishedUnit::Months => Unit::Months,
        PublishedUnit::Hours => return (None, "hours"),
    };
    (Some(calendar), calendar.name())
}

fn spec(row: &Recommendation) -> TaskSpec {
    let (unit, _) = unit(row.interval.unit);
    let midpoint = Count::midpoint(row.interval.min, row.interval.max);
    TaskSpec {
        work: row.work.into(),
        part: row.part.map(str::to_owned),
        interval_count: unit.map(|_| midpoint),
        interval_unit: unit,
        interval_hours: unit.is_none().then_some(midpoint),
    }
}
