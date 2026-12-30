use axum::http::HeaderMap;
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

use super::{Action, Assignment, Error, hold};
use crate::app::AppState;
use crate::database::printer_ids_value;
use crate::profiles::{locked_roster, retire_grant};
use crate::sign_in::{people, relying_party, session};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Grant {
    Admin,
    /// None includes future local printers. An empty list includes none.
    User(Option<Vec<Uuid>>),
    /// Revoke access and clear the previous printer scope.
    Suspended,
}

/// Lock the same ordered roster as profile removal. Never count a suspended
/// Admin, a removed issuer or a passkey unavailable at the workshop address.
pub(in crate::sign_in) async fn can_remove(
    db: &mut Transaction<'_>,
    target: Uuid,
    passkeys: bool,
    issuers: &[String],
) -> Result<bool, sqlx::Error> {
    let profile = Expr::col(("p", "id"));
    let has_passkey = Expr::exists(
        Query::select()
            .expr(Expr::val(1))
            .from("passkeys")
            .and_where(Expr::col("profile_id").eq(profile.clone()))
            .take(),
    );
    let has_provider = Expr::exists(
        Query::select()
            .expr(Expr::val(1))
            .from("profile_sign_ins")
            .and_where(Expr::col("profile_id").eq(profile.clone()))
            .and_where(super::super::configured_issuer(db.engine(), issuers))
            .take(),
    );
    let select = Query::select()
        .expr(Expr::exists(
            Query::select()
                .expr(Expr::val(1))
                .from_as("profiles", "p")
                .and_where(profile.ne(target))
                .and_where(Expr::col(("p", "suspended")).not())
                .and_where(Expr::col(("p", "workshop_role")).eq("admin"))
                .and_where(Expr::val(passkeys).and(has_passkey).or(has_provider))
                .take(),
        ))
        .take();
    query_tx!(db, select, query_scalar_with, fetch_one)
}

/// The server-side People write. No grant, role or identity from the
/// browser is trusted as proof of the caller's authority.
pub async fn change(
    state: &AppState,
    headers: &HeaderMap,
    target: Uuid,
    version: i64,
    grant: Grant,
) -> Result<(), Error> {
    let assignment = match grant {
        Grant::Admin => Assignment::Admin {
            version,
            suspended: false,
        },
        Grant::User(printer_ids) => Assignment::User {
            version,
            printer_ids,
            suspended: false,
        },
        Grant::Suspended => Assignment::User {
            version,
            printer_ids: Some(Vec::new()),
            suspended: true,
        },
    };
    assign(state, headers, target, assignment).await
}

pub(super) async fn assign(
    state: &AppState,
    headers: &HeaderMap,
    target: Uuid,
    assignment: Assignment,
) -> Result<(), Error> {
    let caller = session::checked_session(state, headers)
        .await?
        .ok_or(Error::Denied)?;
    if !people::access_proof(state, &caller) {
        return Err(Error::Denied);
    }
    let _fence = super::reserve_grant_change(state, &caller, target)
        .await?
        .ok_or(Error::Denied)?;
    let mut tx = state.pool.begin().await?;
    let roster = locked_roster(tx.engine());
    query_tx!(&mut tx, roster, query_with, execute)?;
    if !hold(&mut tx, &caller, Action::Administer).await? || !people::access_proof(state, &caller) {
        return Err(Error::Denied);
    }
    let active_admin = match assignment {
        Assignment::Admin { suspended, .. } => !suspended,
        Assignment::User { .. } => false,
    };
    // Match the reviewed version before reporting a last-Admin refusal.
    // The write rolls back if no other usable Admin remains.
    save(&mut tx, target, assignment).await?;
    if !active_admin
        && !can_remove(
            &mut tx,
            target,
            relying_party::relying_party(state).is_some(),
            &people::issuers(&state.providers),
        )
        .await?
    {
        return Err(Error::LastAdmin);
    }
    retire_grant(&mut tx, target).await?;
    tx.commit().await?;
    Ok(())
}

async fn save(db: &mut Transaction<'_>, target: Uuid, assignment: Assignment) -> Result<(), Error> {
    let (expected_version, role, printers, suspended) = match assignment {
        Assignment::Admin { version, suspended } => (version, "admin", None, suspended),
        Assignment::User {
            version,
            printer_ids,
            suspended,
        } => (version, "user", printer_ids, suspended),
    };
    let update = Query::update()
        .table("profiles")
        .value("workshop_role", role)
        .value("printer_ids", printer_ids_value(db.engine(), printers))
        .value("suspended", suspended)
        .value("access_version", Expr::col("access_version").add(1))
        .and_where(Expr::col("id").eq(target))
        .and_where(Expr::col("access_version").eq(expected_version))
        .take();
    let changed = query_tx!(db, update, query_with, execute)?;
    if changed.rows_affected() != 1 {
        return Err(Error::Conflict);
    }
    Ok(())
}
