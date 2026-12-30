//! Admission of new local profiles from one-time signup codes.

use chrono::{DateTime, Utc};
use prism3d_host_db::{Engine, Pool, Transaction, query_pool, query_tx};
use sea_query::{Expr, ExprTrait, LockType, Query};
use uuid::Uuid;

use crate::database::lock;

#[derive(Clone, Copy)]
pub(crate) enum SignupKind {
    Setup,
    Invite,
}

impl SignupKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Setup => "setup",
            Self::Invite => "invite",
        }
    }
}

/// A locally validated signup code identity, never the code itself. Device and
/// recovery codes are not signup codes for hosted enrollment.
pub(crate) struct SignupCode {
    id: Uuid,
    kind: SignupKind,
    expires_at: Option<DateTime<Utc>>,
}

impl SignupCode {
    pub(crate) fn id(&self) -> Uuid {
        self.id
    }

    pub(crate) fn kind(&self) -> SignupKind {
        self.kind
    }

    pub(crate) fn expires_at(&self) -> Option<DateTime<Utc>> {
        self.expires_at
    }

    pub(crate) async fn join(
        &self,
        tx: &mut Transaction<'_>,
        profile: Uuid,
        name: &str,
    ) -> sqlx::Result<bool> {
        let expected = Expr::col("kind").eq(self.kind.as_str());
        join_with_kind(tx, self.id, Some(expected), profile, name).await
    }
}

pub(super) fn joinable() -> sea_query::SelectStatement {
    Query::select()
        .from("join_codes")
        .and_where(
            Expr::col("id").in_subquery(
                Query::select()
                    .column("id")
                    .from("workshop_joinable_codes")
                    .take(),
            ),
        )
        .take()
}

/// Only the Host classifies the submitted code. Preserve its purpose across
/// the provider round trip, even if another browser consumes the code.
pub(crate) async fn provider_code(pool: &Pool, code: &str) -> sqlx::Result<Option<(Uuid, bool)>> {
    let select = super::matching_code(code)
        .column("id")
        .expr(Expr::col("kind").eq("setup"))
        .take();
    query_pool!(pool, select, query_as_with, fetch_optional)
}

pub(crate) async fn current_setup(pool: &Pool, code: Uuid) -> sqlx::Result<bool> {
    let select = joinable()
        .column("id")
        .and_where(Expr::col("id").eq(code))
        .and_where(Expr::col("kind").eq("setup"))
        .take();
    let live: Option<Uuid> = query_pool!(pool, select, query_scalar_with, fetch_optional)?;
    Ok(live.is_some())
}

/// Validate the exact kind of code before offering hosted enrollment.
pub(crate) async fn signup_code(
    pool: &Pool,
    code: &str,
    kind: SignupKind,
) -> sqlx::Result<Option<SignupCode>> {
    let select = super::matching_code(code)
        .columns(["id", "expires_at"])
        .and_where(Expr::col("kind").eq(kind.as_str()))
        .take();
    let row: Option<(Uuid, Option<DateTime<Utc>>)> =
        query_pool!(pool, select, query_as_with, fetch_optional)?;
    Ok(row.map(|(id, expires_at)| SignupCode {
        id,
        kind,
        expires_at,
    }))
}

/// Consume a valid code and create a profile. The host must save its first
/// verified credential in the same transaction. False if the code is gone.
///
/// # Errors
/// Returns a database error if eligibility or the profile cannot be saved.
pub async fn join(
    tx: &mut Transaction<'_>,
    code: Uuid,
    id: Uuid,
    name: &str,
) -> Result<bool, sqlx::Error> {
    join_with_kind(tx, code, None, id, name).await
}

pub(super) async fn join_with_kind(
    tx: &mut Transaction<'_>,
    code: Uuid,
    expected: Option<Expr>,
    id: Uuid,
    name: &str,
) -> sqlx::Result<bool> {
    if !hold_join_code(tx, code).await? {
        return Ok(false);
    }
    let delete = Query::delete()
        .from_table("join_codes")
        .and_where(Expr::col("id").eq(code))
        .and_where_option(expected)
        .and_where(
            Expr::col("id").in_subquery(
                Query::select()
                    .column("id")
                    .from("workshop_joinable_codes")
                    .and_where(Expr::col("id").eq(code))
                    .take(),
            ),
        )
        .returning_col("kind")
        .take();
    let kind: Option<String> = query_tx!(tx, delete, query_scalar_with, fetch_optional)?;
    let Some(kind) = kind else {
        return Ok(false);
    };
    let admin = matches!(kind.as_str(), "setup" | "admin_recovery");
    let insert = Query::insert()
        .into_table("profiles")
        .columns(["id", "name", "workshop_role"])
        .values_panic([
            Expr::val(id),
            Expr::val(name),
            Expr::val(if admin { "admin" } else { "user" }),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute)?;
    Ok(true)
}

async fn hold_join_code(tx: &mut Transaction<'_>, code: Uuid) -> sqlx::Result<bool> {
    if tx.engine() == Engine::Sqlite {
        // The transaction already holds the writer slot.
        return Ok(true);
    }
    if !hold_inviter(tx, code).await? {
        return Ok(false);
    }
    if let Transaction::Postgres(db) = tx {
        // Take DELETE's table lock before locking the row, to order with
        // setup/recovery rotation's stronger table lock.
        // ast-grep-ignore: owner-handwritten-query
        sqlx::query("lock table join_codes in row exclusive mode")
            .execute(&mut **db)
            .await?;
    }
    // Eligibility is evaluated by the following DELETE, after waiting for any
    // issuer/grant update, code withdrawal, or competing redemption to finish.
    let mut select = Query::select()
        .column("id")
        .from("join_codes")
        .and_where(Expr::col("id").eq(code))
        .take();
    lock(&mut select, tx.engine(), LockType::Update);
    let held: Option<Uuid> = query_tx!(tx, select, query_scalar_with, fetch_optional)?;
    Ok(held.is_some())
}

async fn hold_inviter(tx: &mut Transaction<'_>, code: Uuid) -> sqlx::Result<bool> {
    let issuer = Query::select()
        .column("created_by")
        .from("join_codes")
        .and_where(Expr::col("id").eq(code))
        .and_where(Expr::col("kind").eq("invite"))
        .take();
    let inviter: Option<Option<Uuid>> = query_tx!(tx, issuer, query_scalar_with, fetch_optional)?;
    let Some(inviter) = inviter.flatten() else {
        // Setup/recovery have no inviter. The eligibility view rejects an
        // ordinary invitation without an active Admin as its issuer.
        return Ok(true);
    };
    // Grant changes and profile removal lock profiles before touching codes.
    let mut admin = Query::select()
        .column("id")
        .from("profiles")
        .and_where(Expr::col("id").eq(inviter))
        .take();
    lock(&mut admin, tx.engine(), LockType::Share);
    let held: Option<Uuid> = query_tx!(tx, admin, query_scalar_with, fetch_optional)?;
    Ok(held.is_some())
}
