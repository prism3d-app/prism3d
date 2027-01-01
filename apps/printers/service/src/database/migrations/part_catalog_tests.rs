use chrono::DateTime;
use sea_query::Query;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{POSTGRES, Pool, SQLITE};
use crate::database::{query_pool, query_tx};
use crate::test_database::Database;

#[tokio::test]
async fn catalog_history_upgrade_preserves_existing_details_and_physical_history() {
    let db = Database::before_migrations().await;
    let pool = &db.pool;
    match pool {
        Pool::Postgres(pool) => POSTGRES.run_to(23, pool).await.unwrap(),
        Pool::Sqlite(pool) => SQLITE.run_to(23, pool).await.unwrap(),
    }
    let id = Uuid::from_u128(24);
    let details = json!({
        "kind":"nozzle", "name":"Workshop spare", "code":"W-18",
        "catalog_entry":"example-nozzle", "fit":{"kind":"universal"}, "purchase":null,
    });
    let shelf = json!({"kind":"shelf","name":"Bin A"});
    let actor = json!({"kind":"person","profile_id":Uuid::from_u128(17)});
    let mut tx = pool.begin().await.unwrap();
    let part = Query::insert()
        .into_table("printer_individual_parts")
        .columns(["id", "revision", "details", "place_kind", "place_name"])
        .values_panic([
            id.into(),
            1.into(),
            details.clone().into(),
            "shelf".into(),
            "Bin A".into(),
        ])
        .take();
    query_tx!(&mut tx, part, query_with, execute).unwrap();
    let opening = Query::insert()
        .into_table("printer_individual_part_moves")
        .columns([
            "part_id",
            "part_revision",
            "destination",
            "actor",
            "logged_at",
        ])
        .values_panic([
            id.into(),
            1.into(),
            shelf.clone().into(),
            actor.clone().into(),
            DateTime::from_timestamp(0, 0).unwrap().into(),
        ])
        .take();
    query_tx!(&mut tx, opening, query_with, execute).unwrap();
    tx.commit().await.unwrap();

    pool.migrate().await.unwrap();
    let part = Query::select()
        .columns(["id", "revision", "details", "place_name"])
        .from("printer_individual_parts")
        .take();
    let saved: (Uuid, i32, Value, String) =
        query_pool!(pool, part, query_as_with, fetch_one).unwrap();
    assert_eq!(saved, (id, 1, details, "Bin A".to_owned()));
    let history = Query::select()
        .columns([
            "part_id",
            "part_revision",
            "destination",
            "actor",
            "catalog_change",
        ])
        .from("printer_individual_part_moves")
        .take();
    let saved: (Uuid, i32, Value, Value, Option<Value>) =
        query_pool!(pool, history, query_as_with, fetch_one).unwrap();
    assert_eq!(saved, (id, 1, shelf, actor, None));
}
