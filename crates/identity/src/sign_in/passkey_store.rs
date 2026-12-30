//! Passkeys as the database keeps them (ADR 0004).

use prism3d_host_db::{Pool, Read, Transaction, query_pool, query_read, query_tx};
use sea_query::{
    Asterisk, Expr, ExprTrait, Func, JoinType, LockType, PostgresQueryBuilder, Query,
    SelectStatement,
};
use sea_query_sqlx::SqlxBinder;
use sqlx::AssertSqlSafe;
use sqlx::types::Json;
use uuid::Uuid;
use webauthn_rs::prelude::AuthenticationResult;
use webauthn_rs::prelude::CredentialID;
use webauthn_rs::prelude::Passkey;

use super::cookie::Way;
use crate::database::lock;

/// The credential ids of every passkey on `profile`, so a device that holds one is not asked to
/// make another, which would replace it there.
pub async fn credential_ids(pool: &Pool, profile: Uuid) -> Result<Vec<CredentialID>, sqlx::Error> {
    read_credential_ids(pool.into(), profile).await
}

pub(super) async fn read_credential_ids(
    db: Read<'_, '_>,
    profile: Uuid,
) -> Result<Vec<CredentialID>, sqlx::Error> {
    let select = Query::select()
        .column("credential_id")
        .from("passkeys")
        .and_where(Expr::col("profile_id").eq(profile))
        .take();
    let ids: Vec<Vec<u8>> = query_read!(db, select, query_scalar_with, fetch_all)?;
    Ok(ids.into_iter().collect())
}

/// Raw provider cookies must match the deployment's expected issuer; evidence
/// already admitted by the Host can recheck the same immutable link ID.
pub(super) fn select_way(way: Way, profile: Uuid, issuer: Option<&str>) -> SelectStatement {
    let (table, column, id) = match way {
        Way::Passkey(id) => ("passkeys", "id", id),
        Way::Linked { link, .. } => ("profile_sign_ins", "link_id", link),
        Way::Hosted { link, .. } => ("hosted_identity_links", "id", link),
    };
    let registration = match way {
        Way::Hosted { registration, .. } => Some(Expr::col("registration_id").eq(registration)),
        Way::Passkey(_) | Way::Linked { .. } => None,
    };
    Query::select()
        .column(column)
        .from(table)
        .and_where(Expr::col(column).eq(id))
        .and_where(Expr::col("profile_id").eq(profile))
        .and_where_option(issuer.map(|issuer| Expr::col("issuer").eq(issuer)))
        .and_where_option(registration)
        .take()
}

/// Recheck the exact credential on the same executor as its profile.
/// A write fence keeps both PostgreSQL locks until the transaction ends.
pub(crate) async fn hold_way(
    db: Read<'_, '_>,
    way: Way,
    profile: Uuid,
    issuer: Option<&str>,
) -> sqlx::Result<bool> {
    let mut select = select_way(way, profile, issuer);
    lock(&mut select, db.engine(), LockType::Share);
    let held: Option<Uuid> = query_read!(db, select, query_scalar_with, fetch_optional)?;
    Ok(held.is_some())
}

/// A passkey found by the credential id a browser sent, with the profile it is on.
pub struct Stored {
    pub id: Uuid,
    pub profile: Uuid,
    pub passkey: Passkey,
}

pub async fn by_credential(pool: &Pool, credential: &[u8]) -> Result<Option<Stored>, sqlx::Error> {
    let select = Query::select()
        .columns(["id", "profile_id", "credential"])
        .from("passkeys")
        .and_where(Expr::col("credential_id").eq(credential))
        .take();
    let row: Option<(Uuid, Uuid, Json<Passkey>)> =
        query_pool!(pool, select, query_as_with, fetch_optional)?;
    Ok(row.map(|(id, profile, passkey)| Stored {
        id,
        profile,
        passkey: passkey.0,
    }))
}

/// Take the update lock directly, before locking the browser or its sign-in
/// method (which might be this very key). Verify against the latest counter.
pub(crate) async fn hold_assertion_key(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    credential: &[u8],
) -> sqlx::Result<Option<(Uuid, Json<Passkey>)>> {
    let mut select = Query::select()
        .columns(["id", "credential"])
        .from("passkeys")
        .and_where(Expr::col("profile_id").eq(profile))
        .and_where(Expr::col("credential_id").eq(credential))
        .take();
    lock(&mut select, tx.engine(), LockType::Update);
    query_tx!(tx, select, query_as_with, fetch_optional)
}

/// Records a sign-in with passkey `id`: when it happened, and the counter the passkey reported.
/// The saved passkey is held and read again first, so two sign-ins at once keep the higher counter.
pub async fn used(
    change: &mut Transaction<'_>,
    id: Uuid,
    profile: Uuid,
    result: &AuthenticationResult,
) -> Result<Option<i64>, sqlx::Error> {
    let Some((Json(passkey), version)) = hold_for_use(change, id, profile).await? else {
        return Ok(None);
    };
    record_use(change, id, passkey, result).await?;
    Ok(Some(version))
}

pub(crate) async fn record_use(
    change: &mut Transaction<'_>,
    id: Uuid,
    mut passkey: Passkey,
    result: &AuthenticationResult,
) -> sqlx::Result<()> {
    passkey.update_credential(result);
    let credential =
        serde_json::to_value(&passkey).map_err(|error| sqlx::Error::Encode(error.into()))?;
    let update = Query::update()
        .table("passkeys")
        .value("credential", credential)
        .value("last_used_at", change.now())
        .and_where(Expr::col("id").eq(id))
        .take();
    query_tx!(change, update, query_with, execute)?;
    Ok(())
}

async fn hold_for_use(
    tx: &mut Transaction<'_>,
    id: Uuid,
    profile: Uuid,
) -> sqlx::Result<Option<(Json<Passkey>, i64)>> {
    let select = Query::select()
        .columns([("k", "credential"), ("p", "access_version")])
        .from_as("profiles", "p")
        .join_as(
            JoinType::InnerJoin,
            "passkeys",
            "k",
            Expr::col(("k", "profile_id")).eq(Expr::col(("p", "id"))),
        )
        .and_where(Expr::col(("k", "id")).eq(id))
        .and_where(Expr::col(("p", "id")).eq(profile))
        .and_where(Expr::col(("p", "suspended")).not())
        .take();
    if let Transaction::Postgres(db) = tx {
        // SeaQuery supports one locking clause. Keep both locks in the same read.
        let (mut sql, args) = select.build_sqlx(PostgresQueryBuilder);
        sql.push_str(" FOR SHARE OF p FOR UPDATE OF k");
        return sqlx::query_as_with(AssertSqlSafe(sql), args)
            .fetch_optional(&mut **db)
            .await;
    }
    query_tx!(tx, select, query_as_with, fetch_optional)
}

/// Adds `passkey` to `profile` with its label, and returns its id.
pub async fn add(
    change: &mut Transaction<'_>,
    profile: Uuid,
    passkey: &Passkey,
    label: &str,
) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::new_v4();
    let credential =
        serde_json::to_value(passkey).map_err(|error| sqlx::Error::Encode(error.into()))?;
    let insert = Query::insert()
        .into_table("passkeys")
        .columns(["id", "profile_id", "credential_id", "credential", "label"])
        .values_panic([
            Expr::val(id),
            Expr::val(profile),
            Expr::val(passkey.cred_id().as_ref() as &[u8]),
            Expr::val(credential),
            Expr::val(label),
        ])
        .take();
    query_tx!(change, insert, query_with, execute)?;
    Ok(id)
}

pub(super) async fn rename(
    db: &mut Transaction<'_>,
    id: Uuid,
    profile: Uuid,
    label: &str,
) -> sqlx::Result<bool> {
    let update = Query::update()
        .table("passkeys")
        .value("label", label)
        .and_where(owned_key(id, profile))
        .take();
    let renamed = query_tx!(db, update, query_with, execute)?;
    Ok(renamed.rows_affected() != 0)
}

pub(super) async fn removal_status(
    db: &mut Transaction<'_>,
    id: Uuid,
    profile: Uuid,
) -> sqlx::Result<(bool, i64)> {
    let select = Query::select()
        .expr(Func::count(Expr::case(Expr::col("id").eq(id), 1)).gt(0))
        .expr(Func::count(Expr::col(Asterisk)))
        .from("passkeys")
        .and_where(Expr::col("profile_id").eq(profile))
        .take();
    query_tx!(db, select, query_as_with, fetch_one)
}

pub(super) async fn remove(db: &mut Transaction<'_>, id: Uuid, profile: Uuid) -> sqlx::Result<()> {
    let delete = Query::delete()
        .from_table("passkeys")
        .and_where(owned_key(id, profile))
        .take();
    query_tx!(db, delete, query_with, execute)?;
    Ok(())
}

fn owned_key(id: Uuid, profile: Uuid) -> Expr {
    Expr::col("id")
        .eq(id)
        .and(Expr::col("profile_id").eq(profile))
}
