use sea_query::{Expr, Query};
use serde_json::{Value, json};
use sqlx::types::Json;
use uuid::Uuid;

use super::{POSTGRES, Pool, SQLITE};
use crate::database::{query_pool, query_tx};
use crate::test_database::Database;

async fn run_to(pool: &Pool, version: i64) {
    match pool {
        Pool::Postgres(pool) => POSTGRES.run_to(version, pool).await.unwrap(),
        Pool::Sqlite(pool) => SQLITE.run_to(version, pool).await.unwrap(),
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
    run_to(pool, 11).await;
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
        .columns([
            "destinations",
            "started",
            "finished",
            "photos",
            "progress",
            "plate_check_enabled",
        ])
        .from("job_alert_policy")
        .take();
    let live: (Json<Value>, String, String, Json<Value>, Json<Value>, bool) =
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
            false,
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

#[tokio::test]
async fn job_alerts_plate_upgrade_keeps_the_live_photo_policy_and_pending_photo_claim() {
    let db = Database::before_migrations().await;
    let pool = &db.pool;
    run_to(pool, 11).await;
    let (job, event, target, revision, still) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    let selection = json!([{"id":target, "revision":revision}]);
    seed(pool, &selection, job, event, target, revision).await;
    run_to(pool, 12).await;
    let photo = Query::update()
        .table("job_alert_policy")
        .value("photos", crate::postgres::json(&selection).unwrap())
        .take();
    query_pool!(pool, photo, query_with, execute).unwrap();
    let pending = Query::update()
        .table("job_alert_outbox")
        .value("still_revision", still)
        .value("finish_photo", true)
        .take();
    query_pool!(pool, pending, query_with, execute).unwrap();
    pool.migrate().await.unwrap();
    let policy = Query::select()
        .columns(["photos", "plate_check_enabled"])
        .from("job_alert_policy")
        .take();
    let saved: (Json<Value>, bool) = query_pool!(pool, policy, query_as_with, fetch_one).unwrap();
    assert_eq!(saved, (Json(selection), false));
    let pending = Query::select()
        .columns([
            "event_id",
            "job_id",
            "destination_id",
            "revision",
            "claimed",
            "still_revision",
            "finish_photo",
        ])
        .from("job_alert_outbox")
        .take();
    type AlertRow = (Uuid, Option<Uuid>, Uuid, Uuid, bool, Option<Uuid>, bool);
    let rows: Vec<AlertRow> = query_pool!(pool, pending, query_as_with, fetch_all).unwrap();
    assert_eq!(
        rows,
        [(event, Some(job), target, revision, true, Some(still), true)]
    );
}
