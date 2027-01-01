use chrono::DateTime;
use sea_query::Query;
use serde_json::json;
use uuid::Uuid;

use super::{POSTGRES, Pool, SQLITE};
use crate::database::{query_pool, query_tx};
use crate::test_database::Database;

const SUPPLY: Uuid = Uuid::from_u128(3);
const ORDER: Uuid = Uuid::from_u128(4);
const AUTHOR: Uuid = Uuid::from_u128(5);

#[tokio::test]
async fn the_supplies_upgrade_preserves_counts_and_purchase_links_without_creating_parts() {
    let db = Database::before_migrations().await;
    let pool = &db.pool;
    match pool {
        Pool::Postgres(pool) => POSTGRES.run_to(22, pool).await.unwrap(),
        Pool::Sqlite(pool) => SQLITE.run_to(22, pool).await.unwrap(),
    }
    seed_counted_stock(pool).await;

    pool.migrate().await.unwrap();

    let supply = Query::select()
        .columns(["id", "revision", "on_hand", "details"])
        .from("printer_supplies")
        .take();
    let records: Vec<(Uuid, i32, i32, serde_json::Value)> =
        query_pool!(pool, supply, query_as_with, fetch_all).unwrap();
    assert_eq!(records, [(SUPPLY, 1, 3, json!({"name":"Grease"}))]);
    let history = Query::select()
        .columns([
            "supply_id",
            "supply_revision",
            "kind",
            "on_hand",
            "author_id",
        ])
        .from("printer_supply_movements")
        .take();
    let records: Vec<(Uuid, i32, String, i32, Uuid)> =
        query_pool!(pool, history, query_as_with, fetch_all).unwrap();
    assert_eq!(records, [(SUPPLY, 1, "opening".into(), 3, AUTHOR)]);
    let orders = Query::select()
        .columns(["order_id", "item_id", "ordered", "received"])
        .from("printer_supply_order_lines")
        .take();
    let records: Vec<(Uuid, Uuid, i32, i32)> =
        query_pool!(pool, orders, query_as_with, fetch_all).unwrap();
    assert_eq!(records, [(ORDER, SUPPLY, 5, 3)]);
    let parts = Query::select()
        .column("id")
        .from("printer_individual_parts")
        .take();
    let individual_ids: Vec<Uuid> = query_pool!(pool, parts, query_scalar_with, fetch_all).unwrap();
    assert!(individual_ids.is_empty());
}

async fn seed_counted_stock(pool: &Pool) {
    let mut tx = pool.begin().await.unwrap();
    let item = Query::insert()
        .into_table("printer_parts")
        .columns(["id", "revision", "on_hand", "details"])
        .values_panic([
            SUPPLY.into(),
            1.into(),
            3.into(),
            json!({"name":"Grease"}).into(),
        ])
        .take();
    query_tx!(&mut tx, item, query_with, execute).unwrap();
    let movement = Query::insert()
        .into_table("printer_part_movements")
        .columns([
            "id",
            "part_id",
            "part_revision",
            "kind",
            "previous_count",
            "on_hand",
            "author_id",
            "logged_at",
        ])
        .values_panic([
            Uuid::from_u128(6).into(),
            SUPPLY.into(),
            1.into(),
            "opening".into(),
            0.into(),
            3.into(),
            AUTHOR.into(),
            DateTime::from_timestamp(0, 0).unwrap().into(),
        ])
        .take();
    query_tx!(&mut tx, movement, query_with, execute).unwrap();
    seed_order(&mut tx).await;
    tx.commit().await.unwrap();
}

async fn seed_order(tx: &mut crate::database::Transaction<'_>) {
    let order = Query::insert()
        .into_table("printer_part_orders")
        .columns([
            "id",
            "revision",
            "identity",
            "import_number",
            "request_digest",
            "seller",
            "author_id",
            "added_on",
        ])
        .values_panic([
            ORDER.into(),
            1.into(),
            "order-123".into(),
            1_i64.into(),
            vec![0_u8; 32].into(),
            "Example Tools".into(),
            AUTHOR.into(),
            DateTime::from_timestamp(0, 0).unwrap().into(),
        ])
        .take();
    query_tx!(tx, order, query_with, execute).unwrap();
    let line = Query::insert()
        .into_table("printer_part_order_lines")
        .columns([
            "order_id",
            "line_index",
            "item_id",
            "printed_name",
            "printed_quantity",
            "net_total",
            "ordered",
            "received",
        ])
        .values_panic([
            ORDER.into(),
            0.into(),
            SUPPLY.into(),
            "Grease".into(),
            5_i64.into(),
            "21.50".into(),
            5.into(),
            3.into(),
        ])
        .take();
    query_tx!(tx, line, query_with, execute).unwrap();
}
