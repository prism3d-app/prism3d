use chrono::NaiveDate;
use sea_query::Query;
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
