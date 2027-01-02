//! One contribution per job and physical part, not per position or current occupant.
//! Jobs and their fitting snapshots commit together in the Machines store.

mod abrasive;
pub(crate) use abrasive::run as reconcile_abrasive_wear;
#[cfg(test)]
pub(in crate::printers::parts) use abrasive::{Reconciled, reconcile_one};

use sea_query::{Expr, ExprTrait, Func, Query};
use serde::Serialize;
use uuid::Uuid;

use crate::database::{Transaction, query_tx};
use crate::printers::status::{NozzlePath, NozzlePlan, PrinterStatus};
use crate::printers::usage::ClosedUsage;

const WEAR: &str = "printer_part_print_wear";

/// Capture the fittings while job opening holds the printer row against moves.
pub(in crate::printers) async fn open(
    tx: &mut Transaction<'_>,
    job: Uuid,
    printer: Uuid,
    update: &PrinterStatus,
) -> sqlx::Result<()> {
    let kind = || Expr::cust("details ->> 'kind'");
    let observed_before_printing = update.job_id.as_deref().is_some_and(|id| !id.is_empty())
        && update
            .readings
            .as_ref()
            .is_some_and(|r| r.details.before_printing);
    let fittings = Query::select()
        .expr(job)
        .columns(["id", "revision"])
        .expr(kind().eq("plate"))
        .expr(
            Expr::case(
                Expr::val(observed_before_printing).and(kind().eq("nozzle")),
                Expr::col("place_name"),
            )
            .finally(Expr::val(None::<String>)),
        )
        .from("printer_individual_parts")
        .and_where(Expr::col("printer_id").eq(printer))
        .take();
    let statement = Query::insert()
        .into_table(WEAR)
        .columns([
            "job_id",
            "part_id",
            "opening_revision",
            "is_plate",
            "nozzle_position",
        ])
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
    terminal_id: Option<&str>,
    usage: ClosedUsage<'_>,
) -> sqlx::Result<()> {
    let duration = Query::select()
        .columns([
            "reported_print_start_ms",
            "reported_print_ms",
            "printer_job_id",
        ])
        .from("jobs")
        .and_where(Expr::col("id").eq(job))
        .take();
    let (opening, ending, native): (Option<i64>, Option<i64>, Option<String>) =
        query_tx!(tx, duration, query_as_with, fetch_one)?;
    let print_ms = opening
        .zip(ending)
        .and_then(|(start, end)| end.checked_sub(start).filter(|delta| *delta >= 0));
    if print_ms.is_none() && !finished {
        return Ok(());
    }
    let matching_finish = finished && terminal_id.is_some() && terminal_id == native.as_deref();
    let count = Query::select()
        .expr(Func::count(Expr::col("part_id")))
        .from(WEAR)
        .and_where(Expr::col("job_id").eq(job))
        .and_where(Expr::col("is_plate").eq(true))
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
        .value(
            "planned_filament_mg",
            planned_mass(job, usage.plan.filter(|_| matching_finish)),
        )
        .and_where(Expr::col("job_id").eq(job))
        .and_where(stayed_fitted())
        .take();
    query_tx!(tx, statement, query_with, execute)?;
    if matching_finish {
        abrasive::enqueue(tx, job, usage.nozzle_lengths).await?;
    }
    Ok(())
}

fn stayed_fitted() -> Expr {
    let moved = Query::select()
        .expr(1)
        .from("printer_individual_part_moves")
        .and_where(Expr::col("part_id").equals((WEAR, "part_id")))
        .and_where(Expr::col("part_revision").gt(Expr::col((WEAR, "opening_revision"))))
        .and_where(Expr::col("catalog_change").is_null())
        .take();
    Expr::exists(moved).not()
}

fn planned_mass(job: Uuid, plan: Option<&NozzlePlan>) -> Expr {
    let absent = || Expr::val(None::<i64>);
    let Some(plan) = plan else {
        return absent();
    };
    let single = plan.milligrams(NozzlePath::Only);
    Expr::case(
        Expr::val(single.is_some()).and(fits_path(job, NozzlePath::Only)),
        single,
    )
    .case(
        fits_path(job, NozzlePath::BambuRight),
        plan.milligrams(NozzlePath::BambuRight),
    )
    .case(
        fits_path(job, NozzlePath::BambuLeft),
        plan.milligrams(NozzlePath::BambuLeft),
    )
    .finally(absent())
    .into()
}

fn fits_path(job: Uuid, path: NozzlePath) -> Expr {
    let nozzle = || Expr::col("nozzle_position");
    match path {
        NozzlePath::BambuRight => nozzle().eq("nozzle:bambu:right"),
        NozzlePath::BambuLeft => nozzle().eq("nozzle:bambu:left"),
        NozzlePath::Only => {
            let count = Query::select()
                .expr(Func::count(nozzle()))
                .from(WEAR)
                .and_where(Expr::col("job_id").eq(job))
                .take();
            nozzle().is_not_null().and(Expr::from(count).eq(1))
        }
    }
}

#[derive(Serialize, sqlx::FromRow)]
pub(super) struct Totals {
    pub print_ms: Option<i64>,
    pub prints: Option<i64>,
    pub planned_filament_mg: Option<i64>,
    pub planned_abrasive_filament_mm: Option<i64>,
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
        .expr_as(
            Expr::from(Func::sum(Expr::col("planned_filament_mg"))).cast_as("bigint"),
            "planned_filament_mg",
        )
        .expr_as(
            Expr::from(Func::sum(Expr::col("planned_abrasive_filament_mm"))).cast_as("bigint"),
            "planned_abrasive_filament_mm",
        )
        .from(WEAR)
        .and_where(Expr::col("part_id").eq(part))
        .take();
    query_tx!(tx, statement, query_as_with, fetch_one)
}
