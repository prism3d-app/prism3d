use std::sync::atomic::Ordering;

use reqwest::{Method, StatusCode};
use sea_query::{Expr, ExprTrait, Query};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{Fixture, printer};
use crate::database::{Pool, query_pool};
use crate::printers::maintenance::recommendations::seed_existing;

async fn change_model(pool: &Pool, printer: Uuid, model: &str) {
    let query = Query::update()
        .table("printers")
        .value("model", model)
        .and_where(Expr::col("id").eq(printer))
        .take();
    query_pool!(pool, query, query_with, execute).unwrap();
}

async fn setup(fixture: &Fixture) -> Uuid {
    let pool = &fixture.db.pool;
    let printer = printer(pool, 1).await;
    change_model(pool, printer, "prusa-core-one").await;
    seed_existing(pool).await.unwrap();
    printer
}

fn tasks(log: &Value) -> &[Value] {
    log["tasks"].as_array().unwrap()
}

fn range(log: &Value) -> &Value {
    tasks(log)
        .iter()
        .find(|task| {
            let source = &task["recommendation"];
            source["min"] == 3 && source["max"] == 6 && source["unit"] == "months"
        })
        .unwrap()
}

fn task_path(printer: Uuid, task: &Value) -> String {
    format!(
        "/{printer}/maintenance-tasks/{}",
        task["id"].as_str().unwrap()
    )
}

async fn set_enabled(fixture: &Fixture, printer: Uuid, enabled: bool) -> StatusCode {
    fixture
        .send(
            Method::PUT,
            &format!("/{printer}/maintenance-recommendations"),
            Some(json!({"enabled":enabled})),
        )
        .await
        .status()
}

#[tokio::test]
async fn backfill_uses_exact_models_and_exposes_the_half_month_midpoint() {
    let fixture = Fixture::offline().await;
    setup(&fixture).await;
    printer(&fixture.db.pool, 2).await;
    seed_existing(&fixture.db.pool).await.unwrap();
    let log = fixture.list().await;
    assert_eq!(
        log["printers"][0]["recommendations"],
        json!({"enabled":true,"needs_hours":true})
    );
    assert_eq!(log["printers"][1]["recommendations"], Value::Null);
    let rail = range(&log);
    assert_eq!(rail["interval_count"], 4.5);
    assert_eq!(rail["created_on"], log["today"]);
    assert_eq!(rail["recommendation"]["uses_default"], true);
    let source = url::Url::parse(rail["recommendation"]["source_url"].as_str().unwrap()).unwrap();
    assert_eq!(source.domain(), Some("help.prusa3d.com"));
    assert!(
        tasks(&log)
            .iter()
            .all(|task| task["printer_id"] == log["printers"][0]["id"])
    );
}

#[tokio::test]
async fn edited_removed_and_individually_disabled_defaults_survive_reseeding() {
    let fixture = Fixture::offline().await;
    let printer = setup(&fixture).await;
    let log = fixture.list().await;
    let rail = range(&log);
    let path = task_path(printer, rail);
    let removed = tasks(&log)
        .iter()
        .find(|task| task["id"] != rail["id"])
        .unwrap();
    let edit = json!({
        "task":{"work":"Check my linear rail","interval_count":5.5,"interval_unit":"months"},
        "enabled":false
    });
    assert_eq!(
        fixture.send(Method::PUT, &path, Some(edit)).await.status(),
        204
    );
    assert_eq!(
        fixture
            .send(Method::DELETE, &task_path(printer, removed), None)
            .await
            .status(),
        204
    );
    let pool = &fixture.db.pool;
    change_model(pool, printer, "other-moonraker").await;
    assert!(tasks(&fixture.list().await).is_empty());
    change_model(pool, printer, "prusa-core-one").await;
    seed_existing(pool).await.unwrap();
    let after = fixture.list().await;
    assert_eq!(tasks(&after).len(), tasks(&log).len() - 1);
    assert!(!tasks(&after).iter().any(|task| task["id"] == removed["id"]));
    let rail = range(&after);
    assert_eq!(rail["work"], "Check my linear rail");
    assert_eq!(rail["interval_count"], 5.5);
    assert_eq!(rail["enabled"], false);
    assert_eq!(rail["recommendation"]["uses_default"], false);
}

#[tokio::test]
async fn only_admins_can_pause_recommendations_and_custom_tasks_keep_working() {
    let fixture = Fixture::offline().await;
    let printer = setup(&fixture).await;
    let custom = fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks"),
            Some(json!({
                "task":{"work":"Custom check","interval_count":1,"interval_unit":"days"},
                "last_done_on":"2020-01-01"
            })),
        )
        .await;
    assert_eq!(custom.status(), 201);
    fixture.identity.admin.store(false, Ordering::SeqCst);
    assert_eq!(
        set_enabled(&fixture, printer, false).await,
        StatusCode::FORBIDDEN
    );
    fixture.identity.admin.store(true, Ordering::SeqCst);
    assert_eq!(
        set_enabled(&fixture, printer, false).await,
        StatusCode::NO_CONTENT
    );
    let log = fixture.list().await;
    let rail = range(&log);
    assert_eq!(rail["enabled"], true);
    assert_eq!(rail["recommendation"]["paused"], true);
    assert_eq!(log["printers"][0]["recommendations"]["enabled"], false);
    let refused = fixture
        .send(
            Method::POST,
            &format!("{}/complete", task_path(printer, rail)),
            None,
        )
        .await;
    assert_eq!(refused.status(), 422);
    assert_eq!(fixture.due().await["counts"][printer.to_string()], 1);
    assert_eq!(
        set_enabled(&fixture, printer, true).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        range(&fixture.list().await)["recommendation"]["paused"],
        false
    );
}

#[tokio::test]
async fn an_hour_recommendation_exists_before_the_meter_has_a_reading() {
    let fixture = Fixture::offline().await;
    let printer = setup(&fixture).await;
    let initial = fixture.list().await;
    let hourly = tasks(&initial)
        .iter()
        .find(|task| task["interval_hours"] == 200)
        .unwrap();
    assert_eq!(hourly["is_due"], false);
    assert_eq!(hourly["print_seconds_remaining"], Value::Null);
    let path = task_path(printer, hourly);
    let edit = json!({"task":{"work":hourly["work"],"interval_hours":200},"enabled":false});
    assert_eq!(
        fixture.send(Method::PUT, &path, Some(edit)).await.status(),
        204
    );
    let saved = fixture
        .send(
            Method::PUT,
            &format!("/{printer}/maintenance-hours"),
            Some(json!({"source":"manual","seconds":360_000})),
        )
        .await;
    assert_eq!(saved.status(), 204);
    let after = fixture.list().await;
    let saved = tasks(&after)
        .iter()
        .find(|task| task["id"] == hourly["id"])
        .unwrap();
    assert_eq!(
        after["printers"][0]["recommendations"]["needs_hours"],
        false
    );
    assert_eq!(saved["print_seconds_remaining"], 720_000);
    assert_eq!(saved["due_at_print_seconds"], 1_080_000);
    assert_eq!(saved["enabled"], false);
}
