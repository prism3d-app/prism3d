use std::sync::{Arc, atomic::Ordering};

use reqwest::{Client, StatusCode};
use sea_query::{Expr, Query};
use serde_json::{Value, json};
use uuid::Uuid;

use super::IF_ACCESS;
use crate::Equipment;
use crate::database::{Pool, query_pool};
use crate::startup_tests::{IdentityFixture, listener, test_runtime};
use crate::test_database::Database;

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
        let response = self
            .client
            .get(self.path("/maintenance"))
            .header(IF_ACCESS, format!("{}:0", Uuid::nil()))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        response.json().await.unwrap()
    }

    async fn add(&self, printer: Uuid, draft: Value) -> reqwest::Response {
        self.client
            .post(self.path(&format!("/{printer}/maintenance")))
            .header(IF_ACCESS, format!("{}:0", Uuid::nil()))
            .json(&draft)
            .send()
            .await
            .unwrap()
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
    assert_eq!(
        list["printers"],
        json!([
            {"id":first,"name":"Atlas","model":null,"location":null},
            {"id":second,"name":"Atlas","model":null,"location":null},
        ])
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
