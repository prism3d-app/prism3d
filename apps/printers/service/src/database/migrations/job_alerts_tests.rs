use sea_query::{Expr, Query};
use serde_json::{Value, json};
use sqlx::types::Json;
use uuid::Uuid;

use super::{POSTGRES, Pool, SQLITE};
use crate::database::{query_pool, query_tx};
use crate::test_database::Database;

async fn previous(pool: &Pool) {
    match pool {
        Pool::Postgres(pool) => POSTGRES.run_to(11, pool).await.unwrap(),
        Pool::Sqlite(pool) => SQLITE.run_to(11, pool).await.unwrap(),
    }
}

async fn seed(
    pool: &Pool,
    destinations: &Value,
    job: Uuid,
    event: Uuid,
    target: Uuid,
    revision: Uuid,
) {
    let mut tx = pool.begin().await.unwrap();
    let policy = Query::update()
        .table("job_alert_policy")
        .value("destinations", crate::postgres::json(destinations).unwrap())
        .value("started", "Start {printer}")
        .value("finished", "Finish {printer}")
        .take();
    let jobs = Query::insert()
        .into_table("jobs")
        .columns(["id"])
        .values_panic([Expr::val(job)])
        .take();
    let history = Query::insert()
        .into_table("job_events")
        .columns(["id", "job_id", "kind", "occurred_at"])
        .values_panic([
            Expr::val(event),
            Expr::val(job),
            Expr::val("started"),
            tx.now(),
        ])
        .take();
    let outbox = Query::insert()
        .into_table("job_alert_outbox")
        .columns([
            "event_id",
            "destination_id",
            "revision",
            "message",
            "queued_at",
            "terminal",
            "claimed",
        ])
        .values_panic([
            Expr::val(event),
            Expr::val(target),
            Expr::val(revision),
            Expr::val("Start Bench"),
            tx.now(),
            Expr::val(false),
            Expr::val(true),
        ])
        .take();
    query_tx!(&mut tx, policy, query_with, execute).unwrap();
    query_tx!(&mut tx, jobs, query_with, execute).unwrap();
    query_tx!(&mut tx, history, query_with, execute).unwrap();
    query_tx!(&mut tx, outbox, query_with, execute).unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn job_alerts_upgrade_preserves_text_and_claims_without_opting_in_to_new_events() {
    let db = Database::before_migrations().await;
    let pool = &db.pool;
    previous(pool).await;
    let (job, event, target, revision) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    let destinations = json!([{"id":target, "revision":revision}]);
    seed(pool, &destinations, job, event, target, revision).await;
    pool.migrate().await.unwrap();

    let policy = Query::select()
        .columns(["destinations", "started", "finished", "photos", "progress"])
        .from("job_alert_policy")
        .take();
    let live: (Json<Value>, String, String, Json<Value>, Json<Value>) =
        query_pool!(pool, policy, query_as_with, fetch_one).unwrap();
    assert_eq!(
        live,
        (
            Json(destinations),
            "Start {printer}".to_owned(),
            "Finish {printer}".to_owned(),
            Json(json!([])),
            Json(json!({
                "milestones":[25, 50, 75], "near_end":95,
                "milestones_enabled":false, "near_end_enabled":false, "bambu_error_enabled":false,
            })),
        )
    );
    let queued = Query::select()
        .columns([
            "event_id",
            "job_id",
            "destination_id",
            "revision",
            "claimed",
            "still_revision",
        ])
        .from("job_alert_outbox")
        .take();
    let live: Vec<(Uuid, Uuid, Uuid, Uuid, bool, Option<Uuid>)> =
        query_pool!(pool, queued, query_as_with, fetch_all).unwrap();
    assert_eq!(live, [(event, job, target, revision, true, None)]);
}
