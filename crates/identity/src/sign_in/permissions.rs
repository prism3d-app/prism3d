//! Workshop grants, independent of project membership and device safety checks.
//! Admission is not a substitute for an action check.
mod background;
mod grants;
#[cfg(test)]
mod tests;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::{
    Json, Router,
    routing::{get, put},
};
use chrono::Utc;
use prism3d_host_db::{Engine, Pool, Read, Transaction, query_pool, query_read};
use sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement};
use serde::{Deserialize, Serialize};
use sqlx::types::Json as StoredJson;
use uuid::Uuid;

use super::{cookie::Session, passkey_store, session};
use crate::app::AppState;
use crate::browser_sessions;
use crate::database::{lock, printer_ids};
use crate::error::{ApiError, ApiResult, internal};

pub use crate::PermissionError as Error;
pub use crate::bootstrap::{recovery_code, roster};
pub use background::{BackgroundAdmin, GrantFences, hold_background_admin};
pub(super) use grants::can_remove;
pub use grants::{Grant, change};

/// Only the server constructs an access decision. Neither a cookie nor an
/// inbound profile header carries a role or printer scope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "role", rename_all = "lowercase")]
pub enum Access {
    User {
        profile: Uuid,
        version: i64,
        printer_ids: Option<Vec<Uuid>>,
    },
    Admin {
        profile: Uuid,
        version: i64,
    },
}

/// Owners and current printer assignments must be resolved by the server.
/// An unowned, observed job is not an idle printer.
#[derive(Clone, Copy)]
pub enum Action {
    ViewWorkshop,
    ViewProduction,
    MaintainInventory,
    Submit,
    Assign { printer: Uuid },
    Personal(Uuid),
    ManageRequest { submitter: Uuid },
    Operate { printer: Uuid, job: Job },
    Administer,
}

#[derive(Clone, Copy)]
pub enum Job {
    Idle,
    SubmittedBy(Uuid),
    Observed,
}

impl Access {
    /// The profile that holds this grant.
    #[must_use]
    pub fn profile(&self) -> Uuid {
        match self {
            Self::User { profile, .. } | Self::Admin { profile, .. } => *profile,
        }
    }

    pub fn allows(&self, action: Action) -> bool {
        let profile = self.profile();
        let printers = match self {
            Self::User { printer_ids, .. } => printer_ids.as_deref(),
            Self::Admin { .. } => None,
        };
        let admin = matches!(self, Self::Admin { .. });
        let permitted_printer = |printer| printers.is_none_or(|ids| ids.contains(&printer));
        match action {
            Action::ViewWorkshop
            | Action::ViewProduction
            | Action::MaintainInventory
            | Action::Submit => true,
            Action::Assign { printer } => permitted_printer(printer),
            Action::Personal(owner) => owner == profile,
            Action::ManageRequest { submitter } => admin || submitter == profile,
            Action::Operate { printer, job } => {
                let own = match job {
                    Job::Idle => true,
                    Job::SubmittedBy(owner) => owner == profile,
                    Job::Observed => false,
                };
                (admin || own) && permitted_printer(printer)
            }
            Action::Administer => admin,
        }
    }
}

pub(super) fn routes() -> Router<AppState> {
    Router::new().route("/api/session/permissions", get(preview))
}

pub(super) fn access_routes() -> Router<AppState> {
    Router::new().route("/api/people/{id}/access", put(update))
}

#[derive(Deserialize)]
#[serde(tag = "role", rename_all = "lowercase", deny_unknown_fields)]
enum Assignment {
    Admin {
        version: i64,
        suspended: bool,
    },
    User {
        version: i64,
        suspended: bool,
        // Missing scope must not silently grant every printer.
        #[serde(deserialize_with = "Option::deserialize")]
        printer_ids: Option<Vec<Uuid>>,
    },
}

async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(target): Path<Uuid>,
    Json(body): Json<Assignment>,
) -> ApiResult<StatusCode> {
    if let Assignment::User {
        printer_ids: Some(ids),
        ..
    } = &body
    {
        let mut seen = std::collections::HashSet::new();
        if ids.iter().any(|id| id.is_nil() || !seen.insert(id)) {
            return Err(ApiError::Refused(
                "Choose each printer only once and use a valid ID.",
            ));
        }
    }
    match grants::assign(&state, &headers, target, body).await {
        Ok(()) => Ok(StatusCode::NO_CONTENT),
        Err(Error::Denied) => Err(ApiError::Status(StatusCode::FORBIDDEN)),
        Err(Error::LastAdmin) => Err(ApiError::Conflict(
            "Keep at least one Admin who can sign in.",
        )),
        Err(Error::Conflict) => Err(ApiError::Conflict(
            "Access changed. Review the latest settings.",
        )),
        Err(Error::Database(error)) => Err(ApiError::internal("change workshop access", error)),
    }
}

pub async fn begin(
    state: &AppState,
    headers: &HeaderMap,
    action: Action,
) -> ApiResult<Transaction<'static>> {
    let caller = session::checked_session(state, headers)
        .await
        .map_err(internal("check session"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(internal("check permissions"))?;
    if !hold(&mut tx, &caller, action)
        .await
        .map_err(internal("hold permission"))?
    {
        return Err(ApiError::Status(StatusCode::FORBIDDEN));
    }
    Ok(tx)
}

async fn preview(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, ApiError> {
    let access = current(&state, &headers)
        .await
        .map_err(internal("read workshop permissions"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(access)))
}

/// Resolve access only from a current session, never from request identity headers.
///
/// # Errors
/// Returns a database error if the session or grant cannot be verified.
pub async fn current(state: &AppState, headers: &HeaderMap) -> Result<Option<Access>, sqlx::Error> {
    Ok(session::checked_access(state, headers)
        .await?
        .map(|(_, access)| access))
}

/// Equipment probes and configuration locks can outlast the Admin's grant.
/// Start this only after those waits, and write through the returned transaction.
pub async fn admin_write(state: &AppState, headers: &HeaderMap) -> ApiResult<Transaction<'static>> {
    let caller = session::checked_session(state, headers)
        .await
        .map_err(internal("check session"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let mut tx = match &state.pool {
        Pool::Postgres(pool) => pool
            .begin_with("begin isolation level read committed")
            .await
            .map(Transaction::Postgres),
        Pool::Sqlite(_) => state.pool.begin().await,
    }
    .map_err(internal("begin equipment change"))?;
    if !hold(&mut tx, &caller, Action::Administer)
        .await
        .map_err(internal("authorize equipment change"))?
    {
        return Err(ApiError::Status(StatusCode::FORBIDDEN));
    }
    Ok(tx)
}

/// Recheck an already authenticated request on the write transaction.
/// Don't take another pool connection while this one is held.
pub async fn recheck(
    state: &AppState,
    headers: &HeaderMap,
    db: &mut Transaction<'_>,
    action: Action,
) -> Result<bool, sqlx::Error> {
    let Some(caller) = session::presented(state, headers, (&mut *db).into()).await? else {
        return Ok(false);
    };
    Ok(
        hold_bound_grant(db.into(), &caller.session, action, caller.issuer)
            .await?
            .is_some(),
    )
}

/// Profile first, then the exact credential. Both locks outlive the
/// decision so the write and a concurrent revocation are serialized.
pub async fn hold(
    db: &mut Transaction<'_>,
    caller: &Session,
    action: Action,
) -> Result<bool, sqlx::Error> {
    Ok(hold_grant(db, caller, action).await?.is_some())
}

/// Workers can see newer job state at dispatch. Keep the verified grant
/// available for that decision without another database lookup.
pub async fn hold_grant(
    db: &mut Transaction<'_>,
    caller: &Session,
    action: Action,
) -> Result<Option<Access>, sqlx::Error> {
    hold_bound_grant(db.into(), caller, action, None).await
}

/// Read admission from the exact grant and credential in one committed
/// snapshot, without holding row locks or reserving a writer.
pub async fn read_session_access(
    pool: &Pool,
    caller: &Session,
) -> Result<Option<Access>, sqlx::Error> {
    read_bound_access(pool, caller, None).await
}

pub(super) async fn read_bound_access(
    pool: &Pool,
    caller: &Session,
    issuer: Option<&str>,
) -> Result<Option<Access>, sqlx::Error> {
    if caller.expired() {
        return Ok(None);
    }
    let way = passkey_store::select_way(caller.way, caller.profile_id, issuer);
    let select = select_grant(pool.engine(), caller.profile_id, caller.version)
        .and_where(Expr::exists(way))
        .and_where(Expr::exists(browser_sessions::select_live(
            caller.installation_id,
            caller.id,
            Utc::now(),
        )))
        .take();
    let access = grant_row(pool.into(), select, caller.profile_id, caller.version).await?;
    Ok(access.filter(|_| !caller.expired()))
}

/// A queued writer blocks later background readers. Only an authenticated
/// Admin may join that queue. Release the read snapshot before waiting and
/// recheck the same session in the mutation transaction after acquisition.
pub(super) async fn reserve_grant_change(
    state: &AppState,
    caller: &Session,
    target: Uuid,
) -> sqlx::Result<Option<tokio::sync::OwnedRwLockWriteGuard<()>>> {
    if !read_session_access(&state.pool, caller)
        .await?
        .is_some_and(|access| access.allows(Action::Administer))
    {
        return Ok(None);
    }
    Ok(Some(state.grant_fences.changing(target).await))
}

async fn hold_bound_grant(
    mut db: Read<'_, '_>,
    caller: &Session,
    action: Action,
    issuer: Option<&str>,
) -> Result<Option<Access>, sqlx::Error> {
    if caller.expired() {
        return Ok(None);
    }
    let mut select = select_grant(db.engine(), caller.profile_id, caller.version);
    lock(&mut select, db.engine(), LockType::Share);
    let Some(actor) = grant_row(db.reborrow(), select, caller.profile_id, caller.version).await?
    else {
        return Ok(None);
    };
    Ok((actor.allows(action)
        && passkey_store::hold_way(db.reborrow(), caller.way, caller.profile_id, issuer).await?
        && browser_sessions::hold_live(db, caller.installation_id, caller.id, Utc::now()).await?
        && !caller.expired())
    .then_some(actor))
}

/// Read the exact current grant without providing a fence for a later write.
pub async fn access(
    pool: &Pool,
    profile: Uuid,
    version: i64,
) -> Result<Option<Access>, sqlx::Error> {
    grant_row(
        pool.into(),
        select_grant(pool.engine(), profile, version),
        profile,
        version,
    )
    .await
}

fn select_grant(engine: Engine, profile: Uuid, version: i64) -> SelectStatement {
    Query::select()
        .column("workshop_role")
        .expr(printer_ids(engine, "printer_ids"))
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .and_where(Expr::col("access_version").eq(version))
        .and_where(Expr::col("suspended").not())
        .take()
}

async fn grant_row(
    db: Read<'_, '_>,
    select: SelectStatement,
    profile: Uuid,
    version: i64,
) -> Result<Option<Access>, sqlx::Error> {
    let row: Option<(String, Option<StoredJson<Vec<Uuid>>>)> =
        query_read!(db, select, query_as_with, fetch_optional)?;
    Ok(row.and_then(|(role, printer_ids)| match role.as_str() {
        "admin" if printer_ids.is_none() => Some(Access::Admin { profile, version }),
        "user" => Some(Access::User {
            profile,
            version,
            printer_ids: printer_ids.map(|ids| ids.0),
        }),
        _ => None,
    }))
}

/// The saved grant version for an active profile, if it still exists.
///
/// # Errors
/// Returns a database error if the profile cannot be read.
pub async fn version(pool: &Pool, profile: Uuid) -> Result<Option<i64>, sqlx::Error> {
    let select = Query::select()
        .column("access_version")
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .and_where(Expr::col("workshop_role").is_in(["admin", "user"]))
        .and_where(Expr::col("suspended").not())
        .take();
    query_pool!(pool, select, query_scalar_with, fetch_optional)
}
