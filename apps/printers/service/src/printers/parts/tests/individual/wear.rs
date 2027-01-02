use std::sync::atomic::Ordering;

use super::{Workshop, add, detail, holding, move_part, printer, query_pool, saved_printer};
use crate::database::Pool;
use crate::printers::{jobs::Jobs, status::PrinterStatus};
use reqwest::{Method, StatusCode};
use sea_query::{Expr, Func, Query};
use serde_json::{Value, json};
use uuid::Uuid;

fn fitted(printer: Uuid, position: &str) -> Value {
    json!({"kind":"printer","printer_id":printer,"position":position})
}

async fn add_fitted(workshop: &Workshop, printer: Uuid, kind: &str, position: &str) -> String {
    add(
        workshop,
        json!({"details":{"kind":kind,"name":position},"place":fitted(printer,position)}),
    )
    .await
}

async fn observe(jobs: &mut Jobs, pool: &Pool, id: &str, state: &str, elapsed: f64) {
    let status = PrinterStatus {
        state: "connected".into(),
        job_state: Some(state.into()),
        job_id: Some(id.into()),
        job_name: Some("fixture.gcode".into()),
        print_duration: Some(elapsed),
        ..PrinterStatus::unavailable()
    };
    jobs.observe(pool, &status).await.unwrap();
}

async fn totals(workshop: &Workshop, id: &str, ms: Option<i64>, prints: Option<i64>) {
    assert_eq!(
        detail(workshop, id).await["wear"],
        json!({"print_ms":ms,"prints":prints}),
        "{id}",
    );
}

async fn workshop() -> Workshop {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    workshop
}

#[tokio::test]
async fn print_time_follows_individual_parts_across_jobs_and_failed_prints() {
    let workshop = workshop().await;
    let left_machine = printer(&workshop).await;
    let other_machine = saved_printer(&workshop, 10002).await;
    let left = add_fitted(&workshop, left_machine, "nozzle", "Left").await;
    let right = add_fitted(&workshop, left_machine, "nozzle", "Right").await;
    let plate = add_fitted(&workshop, left_machine, "plate", "Bed").await;
    let spare = add(&workshop, super::part("Spare", holding())).await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(left_machine);
    observe(&mut jobs, pool, "1", "printing", 5.0).await;
    observe(&mut jobs, pool, "1", "complete", 8.25).await;
    observe(&mut jobs, pool, "1", "complete", 80.0).await;
    totals(&workshop, &left, Some(3250), None).await;
    totals(&workshop, &right, Some(3250), None).await;
    totals(&workshop, &plate, Some(3250), Some(1)).await;
    totals(&workshop, &spare, None, None).await;

    assert_eq!(
        move_part(&workshop, &left, 1, fitted(other_machine, "Only"))
            .await
            .status(),
        StatusCode::NO_CONTENT,
    );
    observe(&mut jobs, pool, "2", "printing", 1.0).await;
    observe(&mut jobs, pool, "2", "error", 2.0).await;
    let mut other = Jobs::new(other_machine);
    observe(&mut other, pool, "3", "printing", 0.0).await;
    observe(&mut other, pool, "3", "complete", 4.0).await;
    totals(&workshop, &left, Some(7250), None).await;
    totals(&workshop, &right, Some(4250), None).await;
    totals(&workshop, &plate, Some(4250), Some(1)).await;
}

#[tokio::test]
async fn a_part_moved_during_one_job_is_not_credited_any_of_its_unsplit_duration() {
    let workshop = workshop().await;
    let machine = printer(&workshop).await;
    let part = add_fitted(&workshop, machine, "nozzle", "Tracked").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    observe(&mut jobs, pool, "1", "printing", 4.0).await;
    for (revision, destination) in [(1, holding()), (2, fitted(machine, "Tracked"))] {
        assert_eq!(
            move_part(&workshop, &part, revision, destination)
                .await
                .status(),
            StatusCode::NO_CONTENT,
        );
    }
    observe(&mut jobs, pool, "1", "complete", 9.0).await;
    totals(&workshop, &part, None, None).await;
}

#[tokio::test]
async fn a_job_without_recorded_fittings_does_not_credit_parts_added_after_opening() {
    let workshop = workshop().await;
    let machine = printer(&workshop).await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    observe(&mut jobs, pool, "1", "printing", 0.0).await;
    let plate = add_fitted(&workshop, machine, "plate", "Later").await;
    observe(&mut jobs, pool, "1", "complete", 6.0).await;
    let select = Query::select()
        .expr(Func::count(Expr::col("part_id")))
        .from("printer_part_print_wear")
        .take();
    let contributions: i64 = query_pool!(pool, select, query_scalar_with, fetch_one).unwrap();
    assert_eq!(contributions, 0);
    totals(&workshop, &plate, None, None).await;
}

#[tokio::test]
async fn a_catalog_edit_does_not_interrupt_a_fitting_or_turn_zero_time_into_unknown() {
    let workshop = workshop().await;
    let machine = printer(&workshop).await;
    let plate = add_fitted(&workshop, machine, "plate", "Bed").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    observe(&mut jobs, pool, "1", "printing", 5.0).await;
    assert_eq!(
        workshop
            .request_at(
                Method::PUT,
                &format!("/parts/{plate}/catalog"),
                Some(json!({"revision":1,"catalog_entry":"example-plate","catalog_size":null})),
            )
            .await
            .status(),
        StatusCode::NO_CONTENT,
    );
    observe(&mut jobs, pool, "1", "complete", 5.0).await;
    totals(&workshop, &plate, Some(0), Some(1)).await;
}

#[tokio::test]
async fn a_finished_job_does_not_choose_between_multiple_recorded_plates() {
    let workshop = workshop().await;
    let machine = printer(&workshop).await;
    let bed = add_fitted(&workshop, machine, "plate", "Bed").await;
    let other = add_fitted(&workshop, machine, "plate", "Other").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    observe(&mut jobs, pool, "1", "printing", 0.0).await;
    observe(&mut jobs, pool, "1", "complete", 4.0).await;
    totals(&workshop, &bed, Some(4000), None).await;
    totals(&workshop, &other, Some(4000), None).await;
}
