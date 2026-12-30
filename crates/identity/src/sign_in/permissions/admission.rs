//! Combine the live browser, exact sign-in method, and current workshop grant.

use axum::http::HeaderMap;
use chrono::Utc;
use prism3d_host_db::{Pool, Read, Transaction};
use sea_query::{Expr, LockType};
use uuid::Uuid;

use super::{Access, Action, grant_row, select_grant};
use crate::app::AppState;
use crate::browser_sessions;
use crate::cookie::{Session, Way};
use crate::database::lock;
use crate::sign_in::{passkey_store, session};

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
    caller.hold(db, action).await
}

impl session::PresentedSession<'_> {
    /// A presented provider session must also match its configured issuer.
    pub(crate) async fn hold(
        &self,
        db: &mut Transaction<'_>,
        action: Action,
    ) -> sqlx::Result<bool> {
        self.hold_with_confirmation(db, action, None).await
    }

    pub(in crate::sign_in) async fn hold_with_confirmation(
        &self,
        db: &mut Transaction<'_>,
        action: Action,
        confirmation: Option<Uuid>,
    ) -> sqlx::Result<bool> {
        Ok(hold_bound_grant(
            db.into(),
            &self.session,
            action,
            self.issuer,
            LockType::Share,
            confirmation,
        )
        .await?
        .is_some())
    }
}

/// Profile first, then the exact credential and browser. The locks outlive
/// the decision so the write and a concurrent revocation are serialized.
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
    hold_bound_grant(db.into(), caller, action, None, LockType::Share, None).await
}

pub(in crate::sign_in) async fn hold_for_renewal(
    db: &mut Transaction<'_>,
    caller: &session::PresentedSession<'_>,
) -> sqlx::Result<bool> {
    Ok(hold_bound_grant(
        db.into(),
        &caller.session,
        Action::ViewWorkshop,
        caller.issuer,
        LockType::Update,
        None,
    )
    .await?
    .is_some())
}

/// Read admission from the exact grant and credential in one committed
/// snapshot, without holding row locks or reserving a writer.
pub async fn read_session_access(
    pool: &Pool,
    caller: &Session,
) -> Result<Option<Access>, sqlx::Error> {
    read_bound_access(pool, caller, None).await
}

pub(in crate::sign_in) async fn read_bound_access(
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

async fn hold_bound_grant(
    mut db: Read<'_, '_>,
    caller: &Session,
    action: Action,
    issuer: Option<&str>,
    session_lock: LockType,
    confirmation: Option<Uuid>,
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
    // Returning sign-in holds its passkey before replacing a browser session.
    // Hold any additional confirmation key after the profile but before that session.
    if let Some(key) = confirmation
        && !passkey_store::hold_way(db.reborrow(), Way::Passkey(key), caller.profile_id, None)
            .await?
    {
        return Ok(None);
    }
    Ok((actor.allows(action)
        && passkey_store::hold_way(db.reborrow(), caller.way, caller.profile_id, issuer).await?
        && browser_sessions::hold_live(
            db,
            caller.installation_id,
            caller.id,
            Utc::now(),
            session_lock,
        )
        .await?
        && !caller.expired())
    .then_some(actor))
}
