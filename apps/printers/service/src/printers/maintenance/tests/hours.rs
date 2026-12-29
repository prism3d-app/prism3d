use std::sync::atomic::Ordering;

use chrono::{DateTime, TimeDelta, Utc};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{Fixture, draft, printer};
use crate::printers::hours::{Evidence, Reported, Watcher};
use crate::printers::store::{Connection, connection};

fn hourly_task() -> Value {
    json!({ "work": "Replace nozzle", "interval_hours": 2 })
}

async fn write_hours(fixture: &Fixture, printer: Uuid, input: Value) -> reqwest::Response {
    fixture
        .send(
            Method::PUT,
            &format!("/{printer}/maintenance-hours"),
            Some(input),
        )
        .await
}

async fn set_hours(fixture: &Fixture, printer: Uuid, seconds: i64) {
    let saved = write_hours(
        fixture,
        printer,
        json!({ "source": "manual", "seconds": seconds }),
    )
    .await;
    assert_eq!(saved.status(), StatusCode::NO_CONTENT);
}

async fn add_task(
    fixture: &Fixture,
    printer: Uuid,
    task: Value,
    last_done_on: Option<&str>,
) -> reqwest::Response {
    fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks"),
            Some(json!({ "task": task, "last_done_on": last_done_on })),
        )
        .await
}

#[tokio::test]
async fn only_admins_can_change_hours_and_a_missing_meter_is_not_zero() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let missing = add_task(&fixture, printer, hourly_task(), None).await;
    assert_eq!(missing.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        missing.json::<Value>().await.unwrap()["code"],
        "maintenance_hours_required"
    );
    for (body, code) in [
        (
            json!({"source":"manual","seconds":-1}),
            "maintenance_hours_value",
        ),
        (json!({"source":"reported"}), "maintenance_hours_unreported"),
    ] {
        let response = write_hours(&fixture, printer, body).await;
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(response.json::<Value>().await.unwrap()["code"], code);
    }
    fixture.identity.admin.store(false, Ordering::SeqCst);
    let denied = write_hours(&fixture, printer, json!({"source":"manual","seconds":0})).await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert_eq!(fixture.list().await["printers"], json!([]));
    fixture.identity.admin.store(true, Ordering::SeqCst);
    let log = fixture.list().await;
    assert_eq!(log["printers"][0]["print_hours"]["source"], "unavailable");
    assert_eq!(log["printers"][0]["print_hours"]["seconds"], Value::Null);
    assert_eq!(log["tasks"], json!([]));
}

#[tokio::test]
async fn a_manual_correction_does_not_count_as_printing() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    set_hours(&fixture, printer, 36_000).await;
    let added = add_task(&fixture, printer, hourly_task(), None).await;
    assert_eq!(added.status(), StatusCode::CREATED);
    set_hours(&fixture, printer, 144_000).await;
    let log = fixture.list().await;
    let meter = &log["printers"][0]["print_hours"];
    assert_eq!(meter["source"], "manual");
    assert_eq!(meter["seconds"], 144_000);
    assert_eq!(meter["baseline_by"], json!(Uuid::nil()));
    assert_eq!(meter["partial"], true);
    let task = &log["tasks"][0];
    assert_eq!(task["due_on"], Value::Null);
    assert_eq!(task["due_at_print_seconds"], 151_200);
    assert_eq!(task["print_seconds_remaining"], 7_200);
    assert_eq!(task["is_due"], false);
    assert_eq!(fixture.due().await["counts"], json!({}));
}

#[tokio::test]
async fn a_combined_task_uses_calendar_when_backdated_hours_are_unknown() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    set_hours(&fixture, printer, 36_000).await;
    let mut task = hourly_task();
    task["interval_count"] = json!(1);
    task["interval_unit"] = json!("days");
    let added = add_task(&fixture, printer, task, Some("2024-02-29")).await;
    assert_eq!(added.status(), StatusCode::CREATED);
    let log = fixture.list().await;
    let task = &log["tasks"][0];
    assert_eq!(task["due_on"], "2024-03-01");
    assert_eq!(task["print_seconds_remaining"], Value::Null);
    assert_eq!(task["is_due"], true);
    assert_eq!(fixture.due().await["counts"][printer.to_string()], 1);
    complete_and_backdate(&fixture, printer, task["id"].as_str().unwrap()).await;
}

async fn complete_and_backdate(fixture: &Fixture, printer: Uuid, task: &str) {
    let marked = fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks/{task}/complete"),
            None,
        )
        .await;
    assert_eq!(marked.status(), StatusCode::CREATED);
    let entry = marked.json::<Uuid>().await.unwrap();
    let after = fixture.list().await;
    assert_eq!(after["tasks"][0]["print_seconds_remaining"], 7_200);
    assert_eq!(after["tasks"][0]["is_due"], false);
    let corrected = fixture
        .send(
            Method::PUT,
            &format!("/{printer}/maintenance/{entry}"),
            Some(draft("Replace nozzle", "2024-03-03")),
        )
        .await;
    assert_eq!(corrected.status(), StatusCode::NO_CONTENT);
    let after = fixture.list().await;
    assert_eq!(after["tasks"][0]["due_on"], "2024-03-04");
    assert_eq!(after["tasks"][0]["print_seconds_remaining"], Value::Null);
    assert_eq!(after["tasks"][0]["is_due"], true);
}

#[tokio::test]
async fn reported_progress_can_make_a_combined_task_due_before_its_date() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let meter = connection(&fixture.db.pool, printer)
        .await
        .unwrap()
        .unwrap();
    let mut watch = Watcher::default();
    let started = Utc::now() - TimeDelta::hours(3);
    assert!(report(&fixture, &meter, &mut watch, 36_000.0, 1, started).await);
    let mut combined = hourly_task();
    combined["interval_count"] = json!(3);
    combined["interval_unit"] = json!("weeks");
    let added = add_task(&fixture, printer, combined, None).await;
    assert_eq!(added.status(), StatusCode::CREATED);
    assert_eq!(fixture.due().await["counts"], json!({}));
    assert!(report(&fixture, &meter, &mut watch, 43_200.0, 2, Utc::now()).await);
    let log = fixture.list().await;
    let task = &log["tasks"][0];
    assert_eq!(task["due_at_print_seconds"], 43_200);
    assert_eq!(task["print_seconds_remaining"], 0);
    assert_eq!(task["is_due"], true);
    assert_eq!(fixture.due().await["counts"][printer.to_string()], 1);
}

async fn report(
    fixture: &Fixture,
    connection: &Connection,
    watch: &mut Watcher,
    seconds: f64,
    jobs: i64,
    at: DateTime<Utc>,
) -> bool {
    let evidence = Evidence::Reported(Reported::new(seconds, jobs).unwrap());
    watch
        .record(&fixture.db.pool, connection, evidence, at)
        .await
}

#[tokio::test]
async fn a_backdated_completion_uses_the_progress_at_the_end_of_that_day() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let meter = connection(&fixture.db.pool, printer)
        .await
        .unwrap()
        .unwrap();
    let mut watch = Watcher::default();
    let midnight = "2024-03-01T00:00:00Z".parse::<DateTime<Utc>>().unwrap();
    let before = midnight - TimeDelta::seconds(1);
    assert!(report(&fixture, &meter, &mut watch, 36_000.0, 1, before).await);
    assert!(!report(&fixture, &meter, &mut watch, 36_000.0, 1, midnight).await);
    assert!(report(&fixture, &meter, &mut watch, 43_200.0, 2, Utc::now()).await);
    let response = add_task(&fixture, printer, hourly_task(), Some("2024-02-29")).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let log = fixture.list().await;
    assert_eq!(log["tasks"][0]["print_seconds_remaining"], 0);
    assert_eq!(log["tasks"][0]["is_due"], true);
}

#[tokio::test]
async fn a_corrected_meter_can_return_to_the_printers_number_without_resetting_the_task() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let meter = connection(&fixture.db.pool, printer)
        .await
        .unwrap()
        .unwrap();
    let mut watch = Watcher::default();
    assert!(report(&fixture, &meter, &mut watch, 36_000.0, 1, Utc::now()).await);
    set_hours(&fixture, printer, 72_000).await;
    let created = add_task(&fixture, printer, hourly_task(), None).await;
    assert_eq!(created.status(), StatusCode::CREATED);
    let corrected = fixture.list().await;
    assert_eq!(corrected["printers"][0]["print_hours"]["source"], "manual");
    assert_eq!(corrected["tasks"][0]["due_at_print_seconds"], 79_200);
    let saved = write_hours(&fixture, printer, json!({"source":"reported"})).await;
    assert_eq!(saved.status(), StatusCode::NO_CONTENT);
    let reported = fixture.list().await;
    assert_eq!(reported["printers"][0]["print_hours"]["source"], "reported");
    assert_eq!(reported["printers"][0]["print_hours"]["seconds"], 36_000);
    assert_eq!(reported["tasks"][0]["due_at_print_seconds"], 43_200);
    assert_eq!(reported["tasks"][0]["print_seconds_remaining"], 7_200);
}

#[tokio::test]
async fn adding_hours_to_a_calendar_task_requires_evidence_and_sets_a_baseline() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let task = json!({"work":"Replace nozzle","interval_count":1,"interval_unit":"weeks"});
    let added = add_task(&fixture, printer, task, None).await;
    assert_eq!(added.status(), StatusCode::CREATED);
    let log = fixture.list().await;
    let id = log["tasks"][0]["id"].as_str().unwrap();
    let path = format!("/{printer}/maintenance-tasks/{id}");
    let edit = json!({"task":hourly_task(),"enabled":true});
    let missing = fixture.send(Method::PUT, &path, Some(edit.clone())).await;
    assert_eq!(missing.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(fixture.list().await["tasks"][0]["interval_unit"], "weeks");

    set_hours(&fixture, printer, 3_600).await;
    let saved = fixture.send(Method::PUT, &path, Some(edit)).await;
    assert_eq!(saved.status(), StatusCode::NO_CONTENT);
    let log = fixture.list().await;
    assert_eq!(log["tasks"][0]["interval_unit"], Value::Null);
    assert_eq!(log["tasks"][0]["due_at_print_seconds"], 10_800);
    assert_eq!(log["tasks"][0]["is_due"], false);
}
