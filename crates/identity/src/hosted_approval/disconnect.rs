//! End one hosted sign-in method locally. No request to Identity or the
//! upstream provider is required or implied.

use axum::http::HeaderMap;
use chrono::Utc;
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, LockType, Query};
use thiserror::Error;
use uuid::Uuid;

use super::linking::{LinkError, hold_owner, presented_passkey};
use super::links::{Identity, prune_cutoffs};
use crate::Host;
use crate::browser_sessions::{self, IssueError};
use crate::cookie::Way;
use crate::database::lock;

const LINKS: &str = "hosted_identity_links";

/// Information scoped to the initiating profile, not to the broker account.
#[derive(Debug, PartialEq, Eq)]
pub struct Disconnected {
    pub ended_browsers: u64,
}

/// Remove an owned link only after a fresh login with the alternative
/// personal passkey. That proof ensures a tested way back for an Admin or
/// User and forecloses signing out the current browser. Keep the profile,
/// grants and every unrelated sign-in method.
///
/// Run only after the local owner confirmed the disconnect. The caller
/// supplies the existing browser cookie and the selected non-secret link ID.
///
/// # Errors
/// Refuses missing or stale passkey proof, and reports a missing or foreign
/// link identically. Storage failures roll back the entire disconnect.
pub async fn disconnect(
    host: &Host,
    headers: &HeaderMap,
    link: Uuid,
) -> Result<Disconnected, DisconnectError> {
    let mut tx = host.pool.begin_fence().await?;
    let owner = presented_passkey(host, headers, &mut tx).await?;
    lock_profile(&mut tx, owner.profile_id).await?;
    hold_owner(&mut tx, &owner).await?;
    let identity = owned_identity(&mut tx, owner.profile_id, link).await?;
    prune_cutoffs(&mut tx, Utc::now()).await?;
    identity.lock(&mut tx).await?;
    let now = Utc::now();
    identity.record_cutoff(&mut tx, now).await?;
    let ended_browsers = browser_sessions::revoke_method(
        &mut tx,
        owner.profile_id,
        Way::Hosted {
            registration: identity.registration_id,
            link,
        },
        now,
    )
    .await?;
    delete_link(&mut tx, owner.profile_id, link).await?;
    if !owner.recent() {
        return Err(LinkError::LocalProof.into());
    }
    tx.commit().await?;
    Ok(Disconnected { ended_browsers })
}

async fn lock_profile(tx: &mut Transaction<'_>, profile: Uuid) -> sqlx::Result<()> {
    // Exclude changes under the same user before taking credential/session
    // locks. This also prevents a returning sign-in from racing the deletion.
    let mut select = Query::select()
        .column("id")
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .take();
    lock(&mut select, tx.engine(), LockType::Update);
    query_tx!(tx, select, query_with, execute)?;
    Ok(())
}

async fn owned_identity(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    link: Uuid,
) -> Result<Identity, DisconnectError> {
    let select = Query::select()
        .columns(["registration_id", "issuer", "subject"])
        .from(LINKS)
        .and_where(Expr::col("id").eq(link))
        .and_where(Expr::col("profile_id").eq(profile))
        .take();
    query_tx!(tx, select, query_as_with, fetch_optional)?.ok_or(DisconnectError::Missing)
}

async fn delete_link(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    link: Uuid,
) -> Result<(), DisconnectError> {
    let delete = Query::delete()
        .from_table(LINKS)
        .and_where(Expr::col("id").eq(link))
        .and_where(Expr::col("profile_id").eq(profile))
        .take();
    if query_tx!(tx, delete, query_with, execute)?.rows_affected() != 1 {
        return Err(DisconnectError::Missing);
    }
    Ok(())
}

#[derive(Debug, Error)]
pub enum DisconnectError {
    #[error(transparent)]
    Proof(#[from] LinkError),
    #[error("no such sign-in method on this profile")]
    Missing,
    #[error("could not record the local disconnection")]
    Database(#[from] sqlx::Error),
    #[error("could not end browsers using the hosted method")]
    Browsers(#[from] IssueError),
}

#[cfg(test)]
mod tests;
