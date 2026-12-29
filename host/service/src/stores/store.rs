use prism3d_host_db::{Pool, Transaction, query_pool, query_tx};
use sea_query::{Condition, Expr, ExprTrait, Order, Query, SelectStatement};

use super::{Fields, SavedStore, StoreId};

const TABLE: &str = "saved_stores";
const PUBLIC_FIELDS: [&str; 3] = ["id", "name", "homepage"];

pub(super) enum Add {
    Saved,
    Similar(SavedStore),
    IdInUse,
}

pub(super) async fn list(pool: &Pool) -> sqlx::Result<Vec<SavedStore>> {
    let statement = active();
    query_pool!(pool, statement, query_as_with, fetch_all)
}

pub(super) async fn create(
    tx: &mut Transaction<'_>,
    id: StoreId,
    fields: &Fields,
    separate_from: Option<StoreId>,
) -> sqlx::Result<Add> {
    lock_directory(tx).await?;
    // Repeating the same submission after losing its response cannot add another row.
    let statement = Query::select()
        .columns(["name", "homepage", "archived"])
        .from(TABLE)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    let previous: Option<(String, Option<String>, bool)> =
        query_tx!(tx, statement, query_as_with, fetch_optional)?;
    if let Some((name, homepage, archived)) = previous {
        return Ok(
            if !archived && name == fields.name && homepage == fields.homepage {
                Add::Saved
            } else {
                Add::IdInUse
            },
        );
    }
    if let Some(store) = similar(tx, fields).await?
        && Some(store.id) != separate_from
    {
        return Ok(Add::Similar(store));
    }
    let statement = Query::insert()
        .into_table(TABLE)
        .columns(["id", "name", "name_key", "homepage", "homepage_host"])
        .values([
            Expr::val(id.0),
            Expr::val(&fields.name),
            Expr::val(&fields.name_key),
            Expr::val(fields.homepage.as_deref()),
            Expr::val(fields.homepage_host.as_deref()),
        ])
        .expect("a new saved store supplies all insert fields")
        .take();
    query_tx!(tx, statement, query_with, execute)?;
    Ok(Add::Saved)
}

async fn lock_directory(tx: &mut Transaction<'_>) -> sqlx::Result<()> {
    // SQLite already reserved its writer. PostgreSQL must also serialize the duplicate
    // check with every write, including when there is no matching row to lock.
    if let Transaction::Postgres(tx) = tx {
        // ast-grep-ignore: owner-handwritten-query
        sqlx::query("set local lock_timeout = '5s'")
            .execute(&mut **tx)
            .await?;
        // ast-grep-ignore: owner-handwritten-query
        sqlx::query("lock table saved_stores in share row exclusive mode")
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

async fn similar(tx: &mut Transaction<'_>, fields: &Fields) -> sqlx::Result<Option<SavedStore>> {
    let mut matches = Condition::any();
    if !fields.name_key.is_empty() {
        matches = matches.add(Expr::col("name_key").eq(&fields.name_key));
    }
    if let Some(host) = &fields.homepage_host {
        matches = matches.add(Expr::col("homepage_host").eq(host));
    }
    if matches.is_empty() {
        return Ok(None);
    }
    let statement = active().cond_where(matches).limit(1).take();
    query_tx!(tx, statement, query_as_with, fetch_optional)
}

fn active() -> SelectStatement {
    Query::select()
        .columns(PUBLIC_FIELDS)
        .from(TABLE)
        .and_where(Expr::col("archived").eq(false))
        .order_by("name_key", Order::Asc)
        .order_by("id", Order::Asc)
        .take()
}

pub(super) async fn edit(
    tx: &mut Transaction<'_>,
    id: StoreId,
    fields: &Fields,
) -> sqlx::Result<bool> {
    let statement = Query::update()
        .table(TABLE)
        .value("name", &fields.name)
        .value("name_key", &fields.name_key)
        .value("homepage", fields.homepage.as_deref())
        .value("homepage_host", fields.homepage_host.as_deref())
        .and_where(Expr::col("id").eq(id.0))
        .and_where(Expr::col("archived").eq(false))
        .take();
    Ok(query_tx!(tx, statement, query_with, execute)?.rows_affected() == 1)
}

pub(super) async fn archive(tx: &mut Transaction<'_>, id: StoreId) -> sqlx::Result<bool> {
    let statement = Query::update()
        .table(TABLE)
        .value("archived", true)
        .and_where(Expr::col("id").eq(id.0))
        .take();
    Ok(query_tx!(tx, statement, query_with, execute)?.rows_affected() == 1)
}
