use std::sync::{Arc, atomic::Ordering};

use reqwest::{Client, Method, StatusCode};
use sea_query::{Expr, Query};
use serde_json::{Value, json};
use uuid::Uuid;

use super::IF_ACCESS;
use crate::Equipment;
use crate::database::{Pool, query_pool};
use crate::startup_tests::{IdentityFixture, listener, test_runtime};
use crate::test_database::Database;

mod hours;
mod recommendations;
mod stock;

struct Fixture {
    db: Database,
    client: Client,
    url: String,
    identity: Arc<IdentityFixture>,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Fixture {
    async fn offline() -> Self {
        let db = Database::new().await;
        let identity = Arc::new(IdentityFixture::default());
        identity.admin.store(true, Ordering::SeqCst);
        identity.verified_session.store(true, Ordering::SeqCst);
        let catalog = tempfile::tempdir().unwrap();
        let equipment = Equipment::configured(catalog.path(), "off").unwrap();
        // No printer sessions are resumed: the fixture only has stored equipment.
        let runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
        let (url, server) = listener(runtime.routes()).await;
        Self {
            db,
            client: Client::new(),
            url,
            identity,
            server,
        }
    }

    fn path(&self, suffix: &str) -> String {
        format!("{}/api/printers{suffix}", self.url)
    }

    async fn list(&self) -> Value {
        let response = self.send(Method::GET, "/maintenance", None).await;
        assert_eq!(response.status(), StatusCode::OK);
        response.json().await.unwrap()
    }

    async fn add(&self, printer: Uuid, draft: Value) -> reqwest::Response {
        self.send(
            Method::POST,
            &format!("/{printer}/maintenance"),
            Some(draft),
        )
        .await
    }

    async fn send(&self, method: Method, path: &str, body: Option<Value>) -> reqwest::Response {
        let request = self
            .client
            .request(method, self.path(path))
            .header(IF_ACCESS, format!("{}:0", Uuid::nil()));
        let request = if let Some(body) = body {
            request.json(&body)
        } else {
            request
        };
        request.send().await.unwrap()
    }

    async fn due(&self) -> Value {
        let response = self.send(Method::GET, "/maintenance-due", None).await;
        assert_eq!(response.status(), 200);
        response.json().await.unwrap()
    }
}

async fn printer(pool: &Pool, suffix: u128) -> Uuid {
    let id = Uuid::from_u128(suffix);
    let insert = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "status"])
        .values_panic([
            id.into(),
            "Atlas".into(),
            "http://127.0.0.1:9".into(),
            "unavailable".into(),
        ])
        .take();
    query_pool!(pool, insert, query_with, execute).unwrap();
    id
}

fn draft(work: &str, date: &str) -> Value {
    json!({"work":work,"performed_on":date,"part":"AMS 2","note":"  "})
}

#[tokio::test]
async fn the_offline_log_orders_by_performed_date_not_save_order() {
    let fixture = Fixture::offline().await;
    let first = printer(&fixture.db.pool, 1).await;
    let second = printer(&fixture.db.pool, 2).await;
    assert_eq!(
        fixture
            .add(first, draft("Cleaned", "2024-12-12"))
            .await
            .status(),
        201
    );
    assert_eq!(
        fixture
            .add(second, draft("Adjusted", "2024-11-01"))
            .await
            .status(),
        201
    );
    let list = fixture.list().await;
    let printers = list["printers"].as_array().unwrap();
    assert_eq!(
        printers
            .iter()
            .map(|printer| &printer["id"])
            .collect::<Vec<_>>(),
        [&json!(first), &json!(second)]
    );
    let entries = list["entries"].as_array().unwrap();
    let records: Vec<_> = entries
        .iter()
        .map(|entry| {
            (
                &entry["printer_id"],
                &entry["performed_on"],
                &entry["work"],
                &entry["part"],
                &entry["note"],
            )
        })
        .collect();
    assert_eq!(
        records,
        [
            (
                &json!(first),
                &json!("2024-12-12"),
                &json!("Cleaned"),
                &json!("AMS 2"),
                &Value::Null
            ),
            (
                &json!(second),
                &json!("2024-11-01"),
                &json!("Adjusted"),
                &json!("AMS 2"),
                &Value::Null
            ),
        ]
    );
}

#[tokio::test]
async fn refusing_invalid_or_spoofed_log_input_does_not_save_it() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let empty = fixture.add(printer, draft("  ", "2024-12-12")).await;
    assert_eq!(empty.status(), 422);
    assert_eq!(
        empty.json::<Value>().await.unwrap()["code"],
        "maintenance_work"
    );
    assert_eq!(
        fixture
            .add(printer, draft("Cleaned", "2024-02-30"))
            .await
            .status(),
        400
    );
    for (body, code) in [
        (draft("Cleaned", "0000-12-12"), "maintenance_date"),
        (
            draft(&"a".repeat(super::WORK_LIMIT + 1), "2024-12-12"),
            "maintenance_work",
        ),
    ] {
        let refused = fixture.add(printer, body).await;
        assert_eq!(refused.status(), 422);
        assert_eq!(refused.json::<Value>().await.unwrap()["code"], code);
    }
    let mut spoofed = draft("Cleaned", "2024-12-12");
    spoofed["author_id"] = json!(Uuid::from_u128(19));
    assert_eq!(fixture.add(printer, spoofed).await.status(), 400);
    assert_eq!(fixture.list().await["entries"], json!([]));
    assert_eq!(
        fixture
            .add(printer, draft("Cleaned", "2024-12-12"))
            .await
            .status(),
        201
    );
    assert_eq!(
        fixture.list().await["entries"][0]["author_id"],
        json!(Uuid::nil())
    );
}

#[tokio::test]
async fn printer_removal_cascades_to_maintenance_but_keeps_print_jobs() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let job = Uuid::from_u128(2);
    let insert = Query::insert()
        .into_table("jobs")
        .columns(["id", "printer_id", "printer_name"])
        .values_panic([job.into(), printer.into(), "Atlas".into()])
        .take();
    query_pool!(&fixture.db.pool, insert, query_with, execute).unwrap();
    create_task(&fixture, printer, Some("2024-01-31")).await;
    assert_eq!(
        fixture
            .add(printer, draft("Cleaned", "2024-12-12"))
            .await
            .status(),
        201
    );
    assert_eq!(
        fixture
            .client
            .delete(fixture.path(&format!("/{printer}")))
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    let count = Query::select()
        .expr(Expr::cust("count(*)"))
        .from("printer_maintenance")
        .take();
    let remaining: i64 =
        query_pool!(&fixture.db.pool, count, query_scalar_with, fetch_one).unwrap();
    assert_eq!(remaining, 0);
    let count = Query::select()
        .expr(Expr::cust("count(*)"))
        .from("printer_maintenance_tasks")
        .take();
    let remaining: i64 =
        query_pool!(&fixture.db.pool, count, query_scalar_with, fetch_one).unwrap();
    assert_eq!(remaining, 0);
    let jobs = Query::select()
        .columns(["id", "printer_id", "printer_name"])
        .from("jobs")
        .take();
    let jobs: Vec<(Uuid, Option<Uuid>, String)> =
        query_pool!(&fixture.db.pool, jobs, query_as_with, fetch_all).unwrap();
    assert_eq!(jobs, [(job, None, "Atlas".into())]);
    assert_eq!(
        fixture
            .add(printer, draft("Reopened", "2024-12-12"))
            .await
            .status(),
        404
    );
}

#[tokio::test]
async fn anonymous_requests_cannot_read_or_write_the_log() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    fixture.identity.denied.store(true, Ordering::SeqCst);
    assert_eq!(
        fixture
            .client
            .get(fixture.path("/maintenance"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        fixture
            .add(printer, draft("Cleaned", "2024-12-12"))
            .await
            .status(),
        401
    );
}

fn calendar_draft(work: &str, count: i32) -> Value {
    json!({"work": work, "part": "AMS 2", "interval_unit": "months", "interval_count": count})
}

async fn create_task(fixture: &Fixture, printer: Uuid, last: Option<&str>) -> Value {
    let path = format!("/{printer}/maintenance-tasks");
    let response = fixture
        .send(
            Method::POST,
            &path,
            Some(json!({
                "task": calendar_draft("Check desiccant", 1), "last_done_on": last,
            })),
        )
        .await;
    assert_eq!(response.status(), 201);
    fixture.list().await["tasks"][0].clone()
}

#[tokio::test]
async fn a_new_task_uses_its_added_date_until_work_is_recorded_and_undo_restores_that_date() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let new = create_task(&fixture, printer, None).await;
    let list = fixture.list().await;
    assert_eq!(new["created_on"], list["today"]);
    assert_eq!(new["last_done_on"], Value::Null);
    assert_eq!(list["entries"], json!([]));
    let id = new["id"].as_str().unwrap();
    let complete = fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks/{id}/complete"),
            None,
        )
        .await;
    assert_eq!(complete.status(), 201);
    let entry: Uuid = complete.json().await.unwrap();
    let done = fixture.list().await;
    assert_eq!(done["tasks"][0]["last_done_on"], done["today"]);
    assert_eq!(done["entries"][0]["id"], json!(entry));
    assert_eq!(done["entries"][0]["task_id"], json!(id));
    assert_eq!(done["entries"][0]["author_id"], json!(Uuid::nil()));
    assert_eq!(done["entries"][0]["part"], "AMS 2");
    assert_eq!(
        fixture
            .send(
                Method::DELETE,
                &format!("/{printer}/maintenance/{entry}"),
                None
            )
            .await
            .status(),
        204
    );
    let undone = fixture.list().await;
    assert_eq!(undone["tasks"][0], new);
    assert_eq!(undone["entries"], json!([]));
}

#[tokio::test]
async fn corrections_use_the_latest_performed_date_and_undo_restores_the_previous_schedule() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let task = create_task(&fixture, printer, Some("2024-01-31")).await;
    let id = task["id"].as_str().unwrap();
    let previous = fixture.list().await["entries"][0].clone();
    assert_eq!(task["due_on"], "2024-02-29");
    assert_eq!(
        fixture.due().await,
        json!({"counts": { (printer.to_string()): 1 }})
    );

    let complete = fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks/{id}/complete"),
            None,
        )
        .await;
    assert_eq!(complete.status(), 201);
    let entry: Uuid = complete.json().await.unwrap();
    assert_eq!(fixture.due().await, json!({"counts": {}}));

    let entry_path = format!("/{printer}/maintenance/{entry}");
    for (performed_on, expected) in [("2024-01-29", "2024-02-29"), ("2024-03-31", "2024-04-30")] {
        let corrected = fixture.send(Method::PUT, &entry_path, Some(json!({
            "work": "Check desiccant", "part": "AMS 2", "note": "Repacked", "performed_on": performed_on,
        }))).await;
        assert_eq!(corrected.status(), 204);
        assert_eq!(fixture.list().await["tasks"][0]["due_on"], expected);
    }
    assert_eq!(
        fixture
            .send(Method::DELETE, &entry_path, None)
            .await
            .status(),
        204
    );
    let log = fixture.list().await;
    assert_eq!(log["entries"], json!([previous]));
    assert_eq!(log["tasks"][0]["due_on"], "2024-02-29");
}

#[tokio::test]
async fn turning_off_and_removing_a_task_preserve_its_offline_history() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let task = create_task(&fixture, printer, Some("2024-01-31")).await;
    let path = format!(
        "/{printer}/maintenance-tasks/{}",
        task["id"].as_str().unwrap()
    );
    for (enabled, count) in [(false, 0), (true, 1)] {
        assert_eq!(
            fixture
                .send(
                    Method::PUT,
                    &path,
                    Some(json!({
                        "enabled": enabled, "task": calendar_draft("Renew desiccant", 2),
                    }))
                )
                .await
                .status(),
            204
        );
        let list = fixture.list().await;
        assert_eq!(list["tasks"][0]["enabled"], enabled);
        assert_eq!(list["tasks"][0]["due_on"], "2024-03-31");
        let expected = if count == 0 {
            json!({})
        } else {
            json!({(printer.to_string()): count})
        };
        assert_eq!(fixture.due().await["counts"], expected);
        if !enabled {
            let refused = fixture
                .send(Method::POST, &format!("{path}/complete"), None)
                .await;
            assert_eq!(refused.status(), 422);
            assert_eq!(
                refused.json::<Value>().await.unwrap()["code"],
                "maintenance_task_off"
            );
        }
    }
    assert_eq!(
        fixture.send(Method::DELETE, &path, None).await.status(),
        204
    );
    let after = fixture.list().await;
    assert_eq!(after["tasks"], json!([]));
    assert_eq!(after["entries"].as_array().unwrap().len(), 1);
    assert_eq!(after["entries"][0]["work"], "Check desiccant");
    assert_eq!(after["entries"][0]["author_id"], json!(Uuid::nil()));
    assert_eq!(after["entries"][0]["task_id"], Value::Null);
}

#[tokio::test]
async fn a_task_with_rejected_initial_history_does_not_partially_save() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    // Model a database refusal after the task insert, not a draft-validation refusal.
    match &fixture.db.pool {
        Pool::Postgres(pool) => sqlx::raw_sql(
            "alter table printer_maintenance add constraint reject_part check (part is null)",
        )
        .execute(pool)
        .await
        .map(drop),
        Pool::Sqlite(pool) => sqlx::raw_sql(
            "create trigger reject_part before insert on printer_maintenance
                when NEW.part is not null begin select raise(abort, 'reject part'); end",
        )
        .execute(pool)
        .await
        .map(drop),
    }
    .unwrap();
    let response = fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks"),
            Some(json!({
                "task": calendar_draft("Check desiccant", 1), "last_done_on": "2024-01-31",
            })),
        )
        .await;
    assert_eq!(response.status(), 500);
    let log = fixture.list().await;
    assert_eq!(log["tasks"], json!([]));
    assert_eq!(log["entries"], json!([]));
}

#[tokio::test]
async fn invalid_calendar_drafts_are_refused_without_creating_work_or_a_reminder() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let path = format!("/{printer}/maintenance-tasks");
    for (task, last_done_on, code) in [
        (calendar_draft(" ", 1), None, "maintenance_work"),
        (
            calendar_draft("Invalid interval", 0),
            None,
            "maintenance_interval",
        ),
        (
            calendar_draft("Invalid interval", 1000),
            None,
            "maintenance_interval",
        ),
        (
            calendar_draft("Future work", 1),
            Some("9999-12-31"),
            "maintenance_date",
        ),
    ] {
        let refused = fixture
            .send(
                Method::POST,
                &path,
                Some(json!({ "task": task, "last_done_on": last_done_on })),
            )
            .await;
        assert_eq!(refused.status(), 422);
        assert_eq!(refused.json::<Value>().await.unwrap()["code"], code);
    }
    let log = fixture.list().await;
    assert_eq!(log["tasks"], json!([]));
    assert_eq!(log["entries"], json!([]));
}

#[tokio::test]
async fn calendar_units_survive_api_storage_and_determine_the_due_date() {
    let fixture = Fixture::offline().await;
    let printer = printer(&fixture.db.pool, 1).await;
    let path = format!("/{printer}/maintenance-tasks");
    for (unit, due_on) in [
        ("days", "2024-02-01"),
        ("weeks", "2024-02-13"),
        ("months", "2024-03-30"),
        ("years", "2026-01-30"),
    ] {
        let mut task = calendar_draft(unit, 2);
        task["interval_unit"] = json!(unit);
        let added = fixture
            .send(
                Method::POST,
                &path,
                Some(json!({ "task": task, "last_done_on": "2024-01-30" })),
            )
            .await;
        assert_eq!(added.status(), 201);
        let log = fixture.list().await;
        let saved = log["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|saved| saved["work"] == unit)
            .unwrap();
        assert_eq!(saved["interval_unit"], unit);
        assert_eq!(saved["due_on"], due_on);
    }
}
