//! One contribution per job and physical part, not per position or current occupant.
//! Jobs and their fitting snapshots commit together in the Machines store.

use sea_query::{Expr, ExprTrait, Func, Query};
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Transaction, query_tx};

const WEAR: &str = "printer_part_print_wear";

/// Capture the fittings while job opening holds the printer row against moves.
pub(in crate::printers) async fn open(
    tx: &mut Transaction<'_>,
    job: Uuid,
    printer: Uuid,
) -> sqlx::Result<()> {
    let fittings = Query::select()
        .expr(job)
        .columns(["id", "revision"])
        .expr(Expr::cust("details ->> 'kind'").eq("plate"))
        .from("printer_individual_parts")
        .and_where(Expr::col("printer_id").eq(printer))
        .take();
    let statement = Query::insert()
        .into_table(WEAR)
        .columns(["job_id", "part_id", "opening_revision", "is_plate"])
        .select_from(fittings)
        .expect("opening fittings select each snapshot column")
        .take();
    query_tx!(tx, statement, query_with, execute)?;
    Ok(())
}

/// Count only the observed duration of a job, without using wall time or
/// allocating an elapsed counter across a fitting change. Count a finished
/// plate print only when the opening record identifies a single fitted plate.
pub(in crate::printers) async fn close(
    tx: &mut Transaction<'_>,
    job: Uuid,
    finished: bool,
) -> sqlx::Result<()> {
    let duration = Query::select()
        .columns(["reported_print_start_ms", "reported_print_ms"])
        .from("jobs")
        .and_where(Expr::col("id").eq(job))
        .take();
    let (opening, ending): (Option<i64>, Option<i64>) =
        query_tx!(tx, duration, query_as_with, fetch_one)?;
    let print_ms = opening
        .zip(ending)
        .and_then(|(start, end)| end.checked_sub(start).filter(|delta| *delta >= 0));
    if print_ms.is_none() && !finished {
        return Ok(());
    }
    let count = Query::select()
        .expr(Func::count(Expr::col("part_id")))
        .from(WEAR)
        .and_where(Expr::col("job_id").eq(job))
        .and_where(Expr::col("is_plate").eq(true))
        .take();
    let moved = Query::select()
        .expr(1)
        .from("printer_individual_part_moves")
        .and_where(Expr::col("part_id").equals((WEAR, "part_id")))
        .and_where(Expr::col("part_revision").gt(Expr::col((WEAR, "opening_revision"))))
        .and_where(Expr::col("catalog_change").is_null())
        .take();
    let prints = Expr::case(
        Expr::val(finished)
            .and(Expr::col("is_plate").eq(true))
            .and(Expr::from(count).eq(1)),
        1,
    )
    .finally(Expr::val(None::<i32>));
    let statement = Query::update()
        .table(WEAR)
        .value("print_ms", print_ms)
        .value("prints", prints)
        .and_where(Expr::col("job_id").eq(job))
        .and_where(Expr::exists(moved).not())
        .take();
    query_tx!(tx, statement, query_with, execute)?;
    Ok(())
}

#[derive(Serialize, sqlx::FromRow)]
pub(super) struct Totals {
    pub print_ms: Option<i64>,
    pub prints: Option<i64>,
}

pub(super) async fn totals(tx: &mut Transaction<'_>, part: Uuid) -> sqlx::Result<Totals> {
    let statement = Query::select()
        .expr_as(
            Expr::from(Func::sum(Expr::col("print_ms"))).cast_as("bigint"),
            "print_ms",
        )
        .expr_as(
            Expr::from(Func::sum(Expr::col("prints"))).cast_as("bigint"),
            "prints",
        )
        .from(WEAR)
        .and_where(Expr::col("part_id").eq(part))
        .take();
    query_tx!(tx, statement, query_as_with, fetch_one)
}
