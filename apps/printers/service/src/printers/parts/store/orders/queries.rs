use std::collections::BTreeMap;

use chrono::Utc;
use sea_query::{Expr, ExprTrait, Func, LockType, Order, Query};
use uuid::Uuid;

use crate::database::{Engine, Pool, Read, Transaction, expressions::lock};
use crate::database::{query_pool, query_read, query_tx};

use super::super::super::invoice::selection::ReceiptLine;
use super::super::{Details, SUPPLIES};
use super::{Confirmation, Latest, OrderHeader, OrderId, OrderIdentity, OrderLine};

const ORDERS: &str = "printer_supply_orders";
const LINES: &str = "printer_supply_order_lines";

// Separate advisory namespaces so an ID and an identity cannot lock in reverse order.
const CONFIRMATION_ID_LOCK: i32 = 0x5061_7274;
const ORDER_IDENTITY_LOCK: i32 = 0x4f72_6472;

pub(super) async fn lock_confirmation(
    tx: &mut Transaction<'_>,
    id: OrderId,
    identity: &OrderIdentity,
) -> sqlx::Result<()> {
    if tx.engine() == Engine::Sqlite {
        return Ok(()); // BEGIN IMMEDIATE already reserves the only writer.
    }
    for (namespace, key) in [
        (CONFIRMATION_ID_LOCK, id.0.to_string()),
        (ORDER_IDENTITY_LOCK, identity.0.clone()),
    ] {
        let lock = Query::select()
            .expr(
                Func::cust("pg_advisory_xact_lock")
                    .arg(namespace)
                    .arg(Func::cust("hashtext").arg(key)),
            )
            .take();
        query_tx!(tx, lock, query_with, execute)?;
    }
    Ok(())
}

pub(super) async fn latest(
    db: Read<'_, '_>,
    identity: &OrderIdentity,
) -> sqlx::Result<Option<Latest>> {
    let query = Query::select()
        .columns(["id", "added_on", "import_number"])
        .from(ORDERS)
        .and_where(Expr::col("identity").eq(identity.0.clone()))
        .order_by("import_number", Order::Desc)
        .limit(1)
        .take();
    query_read!(db, query, query_as_with, fetch_optional)
}

pub(super) async fn digest(tx: &mut Transaction<'_>, id: OrderId) -> sqlx::Result<Option<Vec<u8>>> {
    let query = Query::select()
        .column("request_digest")
        .from(ORDERS)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    query_tx!(tx, query, query_scalar_with, fetch_optional)
}

pub(super) async fn insert_order(
    tx: &mut Transaction<'_>,
    author: Uuid,
    input: &Confirmation,
    import_number: i64,
) -> sqlx::Result<()> {
    let query = Query::insert()
        .into_table(ORDERS)
        .columns([
            "id",
            "revision",
            "identity",
            "import_number",
            "request_digest",
            "seller",
            "order_number",
            "bought_on",
            "currency",
            "author_id",
            "added_on",
        ])
        .values_panic([
            input.selection.id.0.into(),
            1.into(),
            input.identity.0.clone().into(),
            import_number.into(),
            input.request_digest.clone().into(),
            input.purchase.seller.clone().into(),
            input.purchase.order_number.clone().into(),
            input.purchase.bought_on.into(),
            input.purchase.currency.clone().into(),
            author.into(),
            Utc::now().into(),
        ])
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}

pub(super) async fn insert_lines(
    tx: &mut Transaction<'_>,
    order: OrderId,
    lines: Vec<OrderLine<'_>>,
) -> sqlx::Result<()> {
    let mut query = Query::insert();
    query.into_table(LINES).columns([
        "order_id",
        "line_index",
        "item_id",
        "printed_name",
        "printed_quantity",
        "sku",
        "variant",
        "net_total",
        "ordered",
        "received",
    ]);
    for line in lines {
        query.values_panic([
            order.0.into(),
            line.index.into(),
            line.item.into(),
            line.evidence.name.clone().into(),
            i64::from(line.evidence.quantity).into(),
            line.evidence.sku.clone().into(),
            line.evidence.variant.clone().into(),
            line.evidence.net_total.clone().into(),
            line.ordered.into(),
            line.arrived.into(),
        ]);
    }
    query_tx!(tx, query, query_with, execute).map(drop)
}

#[derive(sqlx::FromRow)]
pub(super) struct Counts {
    #[sqlx(rename = "line_index")]
    pub(super) index: i32,
    pub(super) item_id: Uuid,
    pub(super) ordered: i32,
    pub(super) received: i32,
}

#[derive(sqlx::FromRow)]
pub(super) struct OpenRow {
    #[sqlx(flatten)]
    pub(super) order: OrderHeader,
    #[sqlx(flatten)]
    pub(super) line: Counts,
    #[sqlx(json)]
    pub(super) details: Details,
}

pub(super) async fn open(pool: &Pool) -> sqlx::Result<Vec<OpenRow>> {
    const OUTSTANDING: &str = "outstanding";
    let outstanding = Query::select()
        .expr(Expr::val(1))
        .from_as(LINES, OUTSTANDING)
        .and_where(Expr::col((OUTSTANDING, "order_id")).equals((ORDERS, "id")))
        .and_where(Expr::col((OUTSTANDING, "received")).lt(Expr::col((OUTSTANDING, "ordered"))))
        .take();
    let query = Query::select()
        .columns(
            ["id", "revision", "seller", "order_number", "bought_on"]
                .map(|column| (ORDERS, column)),
        )
        .columns(["line_index", "item_id", "ordered", "received"].map(|column| (LINES, column)))
        .column((SUPPLIES, "details"))
        .from(ORDERS)
        .inner_join(LINES, Expr::col((LINES, "order_id")).equals((ORDERS, "id")))
        .inner_join(
            SUPPLIES,
            Expr::col((LINES, "item_id")).equals((SUPPLIES, "id")),
        )
        .and_where(Expr::exists(outstanding))
        .order_by((ORDERS, "added_on"), Order::Desc)
        .order_by((ORDERS, "id"), Order::Asc)
        .order_by((LINES, "line_index"), Order::Asc)
        .take();
    query_pool!(pool, query, query_as_with, fetch_all)
}

pub(super) async fn lock_order(tx: &mut Transaction<'_>, id: OrderId) -> sqlx::Result<Option<i32>> {
    let mut query = Query::select()
        .column("revision")
        .from(ORDERS)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    lock(&mut query, tx.engine(), LockType::Update);
    query_tx!(tx, query, query_scalar_with, fetch_optional)
}

pub(super) async fn read_lines(
    tx: &mut Transaction<'_>,
    order: OrderId,
    requested: &[ReceiptLine],
) -> sqlx::Result<BTreeMap<i32, Counts>> {
    let query = Query::select()
        .columns(["line_index", "item_id", "ordered", "received"])
        .from(LINES)
        .and_where(Expr::col("order_id").eq(order.0))
        .and_where(Expr::col("line_index").is_in(requested.iter().map(|line| line.index)))
        .take();
    let lines: Vec<Counts> = query_tx!(tx, query, query_as_with, fetch_all)?;
    Ok(lines.into_iter().map(|line| (line.index, line)).collect())
}

pub(super) async fn write_received(
    tx: &mut Transaction<'_>,
    order: OrderId,
    line: &Counts,
    received: i32,
) -> sqlx::Result<()> {
    let query = Query::update()
        .table(LINES)
        .value("received", received)
        .and_where(Expr::col("order_id").eq(order.0))
        .and_where(Expr::col("line_index").eq(line.index))
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}

pub(super) async fn write_revision(
    tx: &mut Transaction<'_>,
    id: OrderId,
    revision: i32,
) -> sqlx::Result<()> {
    let query = Query::update()
        .table(ORDERS)
        .value("revision", revision)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    query_tx!(tx, query, query_with, execute).map(drop)
}
