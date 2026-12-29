use chrono::NaiveDate;
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

use super::{POSTGRES, Pool, SQLITE};
use crate::database::query_pool;
use crate::test_database::Database;

#[tokio::test]
async fn calendar_upgrade_gives_existing_profiles_a_default_without_rewriting_their_log() {
    let db = Database::before_migrations().await;
    let pool = &db.pool;
    match pool {
        Pool::Postgres(pool) => POSTGRES.run_to(14, pool).await.unwrap(),
        Pool::Sqlite(pool) => SQLITE.run_to(14, pool).await.unwrap(),
    }
    let printer = Uuid::from_u128(1);
    let profile = Uuid::from_u128(2);
    let entry = Uuid::from_u128(3);
    let date = NaiveDate::from_ymd_opt(2024, 2, 29).unwrap();
    let registry = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "status"])
        .values_panic([
            printer.into(),
            "Bench".into(),
            "http://127.0.0.1:9".into(),
            "unavailable".into(),
        ])
        .take();
    let preferences = Query::insert()
        .into_table("machine_profile_preferences")
        .columns(["profile_id", "fleet_default_view"])
        .values_panic([profile.into(), "compact".into()])
        .take();
    let history = Query::insert()
        .into_table("printer_maintenance")
        .columns(["id", "printer_id", "author_id", "work", "performed_on"])
        .values_panic([
            entry.into(),
            printer.into(),
            profile.into(),
            "Cleaned".into(),
            date.into(),
        ])
        .take();
    query_pool!(pool, registry, query_with, execute).unwrap();
    query_pool!(pool, preferences, query_with, execute).unwrap();
    query_pool!(pool, history, query_with, execute).unwrap();

    pool.migrate().await.unwrap();

    let preferences = Query::select()
        .columns([
            "profile_id",
            "fleet_default_view",
            "maintenance_default_group",
        ])
        .from("machine_profile_preferences")
        .take();
    let prefs: Vec<(Uuid, String, String)> =
        query_pool!(pool, preferences, query_as_with, fetch_all).unwrap();
    assert_eq!(prefs, [(profile, "compact".into(), "due".into())]);

    let history = Query::select()
        .columns([
            "id",
            "printer_id",
            "author_id",
            "performed_on",
            "task_id",
            "work",
        ])
        .from("printer_maintenance")
        .take();
    type LogRow = (Uuid, Uuid, Uuid, NaiveDate, Option<Uuid>, String);
    let log: Vec<LogRow> = query_pool!(pool, history, query_as_with, fetch_all).unwrap();
    assert_eq!(
        log,
        [(entry, printer, profile, date, None, "Cleaned".into())]
    );
}

async fn existing_task(pool: &Pool, printer: Uuid, task: Uuid, date: NaiveDate) {
    let registry = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "status"])
        .values_panic([
            printer.into(),
            "Bench".into(),
            "http://127.0.0.1:9".into(),
            "unavailable".into(),
        ])
        .take();
    let schedule = Query::insert()
        .into_table("printer_maintenance_tasks")
        .columns([
            "id",
            "printer_id",
            "work",
            "interval_count",
            "interval_unit",
            "created_on",
        ])
        .values_panic([
            task.into(),
            printer.into(),
            "Clean".into(),
            2.into(),
            "weeks".into(),
            date.into(),
        ])
        .take();
    query_pool!(pool, registry, query_with, execute).unwrap();
    query_pool!(pool, schedule, query_with, execute).unwrap();
}

#[tokio::test]
async fn print_hour_upgrade_keeps_existing_calendar_tasks_linked_to_their_history() {
    let db = Database::before_migrations().await;
    let pool = &db.pool;
    match pool {
        Pool::Postgres(pool) => POSTGRES.run_to(15, pool).await.unwrap(),
        Pool::Sqlite(pool) => SQLITE.run_to(15, pool).await.unwrap(),
    }
    let [printer, task, entry, author] = [1, 2, 3, 4].map(Uuid::from_u128);
    let date = NaiveDate::from_ymd_opt(2024, 2, 29).unwrap();
    existing_task(pool, printer, task, date).await;
    let history = Query::insert()
        .into_table("printer_maintenance")
        .columns([
            "id",
            "printer_id",
            "author_id",
            "work",
            "performed_on",
            "task_id",
        ])
        .values_panic([
            entry.into(),
            printer.into(),
            author.into(),
            "Cleaned".into(),
            date.into(),
            task.into(),
        ])
        .take();
    query_pool!(pool, history, query_with, execute).unwrap();
    pool.migrate().await.unwrap();
    let schedule = Query::select()
        .columns([
            "interval_count",
            "interval_unit",
            "interval_hours",
            "interval_count_half",
            "interval_hours_half",
        ])
        .from("printer_maintenance_tasks")
        .take();
    let saved: (i32, String, Option<i32>, bool, bool) =
        query_pool!(pool, schedule, query_as_with, fetch_one).unwrap();
    assert_eq!(saved, (2, "weeks".into(), None, false, false));
    assert_completion(pool, (author, date, Some(task), None)).await;
    let remove = Query::delete()
        .from_table("printer_maintenance_tasks")
        .and_where(Expr::col("id").eq(task))
        .take();
    query_pool!(pool, remove, query_with, execute).unwrap();
    assert_completion(pool, (author, date, None, None)).await;
}

async fn assert_completion(pool: &Pool, expected: (Uuid, NaiveDate, Option<Uuid>, Option<i64>)) {
    let history = Query::select()
        .columns(["author_id", "performed_on", "task_id", "print_progress"])
        .from("printer_maintenance")
        .take();
    let actual: (Uuid, NaiveDate, Option<Uuid>, Option<i64>) =
        query_pool!(pool, history, query_as_with, fetch_one).unwrap();
    assert_eq!(actual, expected);
}
