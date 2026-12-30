//! Only proof digests and the immutable approving session reference survive
//! a request. Terminal rows keep the comparison code reserved until expiry.

use chrono::{DateTime, Utc};
use prism3d_host_db::{Engine, Transaction, clock, query_tx};
use sea_query::{Condition, Expr, ExprTrait, Query};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{Error, LIFETIME, Pairing, Purpose, Requester, Review, Session, Started, State};

const TABLE: &str = "browser_pairings";

fn request_time() -> DateTime<Utc> {
    #[cfg(test)]
    if let Ok(now) = super::REQUEST_TIME.try_with(std::cell::Cell::get) {
        return now;
    }
    Utc::now()
}

fn read_time(engine: Engine) -> Expr {
    #[cfg(test)]
    if let Ok(now) = super::REQUEST_TIME.try_with(std::cell::Cell::get) {
        return Expr::val(now);
    }
    clock(engine)
}

// The same two four-character groups appear on both screens. Accept
// typing variations, but never silently drop punctuation or non-ASCII text.
fn comparison_code(input: &str) -> Option<String> {
    if input.len() > 32 {
        return None;
    }
    let mut code = input.replace([' ', '-'], "");
    if code.len() != 8 || !code.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    code.make_ascii_uppercase();
    code.insert(4, '-');
    Some(code)
}

fn code_digest(code: &str) -> Vec<u8> {
    Sha256::new()
        .chain_update(b"prism3d:pairing:code")
        .chain_update(code)
        .finalize()
        .to_vec()
}

fn scoped(site: &Pairing<'_>) -> Condition {
    Condition::all()
        .add(Expr::col("installation_id").eq(site.installation))
        .add(Expr::col("origin").eq(&site.origin))
}

fn bound(site: &Pairing<'_>, requester: &Requester, id: Uuid, purpose: Purpose) -> Condition {
    scoped(site)
        .add(Expr::col("id").eq(id))
        .add(Expr::col("purpose").eq(purpose.name()))
        .add(Expr::col("binding_digest").eq(requester.binding(id, purpose)))
}

pub(super) async fn create(
    tx: &mut Transaction<'_>,
    site: &Pairing<'_>,
    requester: &Requester,
    purpose: Purpose,
) -> Result<Started, Error> {
    let now = request_time();
    let prune = Query::delete()
        .from_table(TABLE)
        .and_where(Expr::col("expires_at").lte(now))
        .take();
    query_tx!(tx, prune, query_with, execute)?;
    let id = Uuid::new_v4();
    // Two groups, not a three-group signup or device code.
    let mut code = crate::profiles::new_code();
    code.truncate(9);
    let expires_at = now + LIFETIME;
    let insert = Query::insert()
        .into_table(TABLE)
        .columns([
            "id",
            "installation_id",
            "origin",
            "purpose",
            "binding_digest",
            "code_digest",
            "expires_at",
        ])
        .values_panic([
            id.into(),
            site.installation.into(),
            site.origin.clone().into(),
            purpose.name().into(),
            requester.binding(id, purpose).into(),
            code_digest(&code).into(),
            expires_at.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute)?;
    Ok(Started {
        id,
        code,
        expires_at,
    })
}

pub(super) async fn status(
    tx: &mut Transaction<'_>,
    site: &Pairing<'_>,
    requester: &Requester,
    id: Uuid,
    purpose: Purpose,
) -> Result<(State, Option<Uuid>, Option<Uuid>), Error> {
    let select = Query::select()
        .columns(["state", "approver_id", "approving_passkey_id"])
        .from(TABLE)
        .cond_where(bound(site, requester, id, purpose))
        .and_where(Expr::col("expires_at").gt(read_time(tx.engine())))
        .take();
    query_tx!(tx, select, query_as_with, fetch_optional)?.ok_or(Error::Unavailable)
}

pub(super) async fn find(
    tx: &mut Transaction<'_>,
    site: &Pairing<'_>,
    code: &str,
    approver: Uuid,
) -> sqlx::Result<Option<Review>> {
    let Some(code) = comparison_code(code) else {
        return Ok(None);
    };
    let select = Query::select()
        .columns(["id", "purpose", "expires_at"])
        .from(TABLE)
        .cond_where(scoped(site))
        .and_where(Expr::col("code_digest").eq(code_digest(&code)))
        .and_where(Expr::col("state").eq("pending"))
        .and_where(Expr::col("expires_at").gt(read_time(tx.engine())))
        .take();
    let found: Option<(Uuid, Purpose, DateTime<Utc>)> =
        query_tx!(tx, select, query_as_with, fetch_optional)?;
    Ok(found.map(|(id, purpose, expires_at)| Review {
        id,
        code,
        purpose,
        origin: site.origin.clone(),
        expires_at,
        approver,
        challenge: None,
    }))
}

pub(super) async fn cancel(
    tx: &mut Transaction<'_>,
    site: &Pairing<'_>,
    requester: &Requester,
    id: Uuid,
    purpose: Purpose,
) -> Result<(), Error> {
    let update = Query::update()
        .table(TABLE)
        .value("state", "cancelled")
        .value("approver_id", Option::<Uuid>::None)
        .value("approving_passkey_id", Option::<Uuid>::None)
        .cond_where(bound(site, requester, id, purpose))
        .and_where(Expr::col("state").is_in(["pending", "approved"]))
        .returning_col("expires_at")
        .take();
    let expiry = query_tx!(tx, update, query_scalar_with, fetch_optional)?;
    live(expiry).map(drop)
}

/// Claim the exact approval before inserting a credential or issuing a
/// session. The caller rolls this back on any failure, including expiry.
pub(super) async fn consume(
    tx: &mut Transaction<'_>,
    site: &Pairing<'_>,
    requester: &Requester,
    id: Uuid,
    purpose: Purpose,
    approval: (Uuid, Uuid),
) -> Result<DateTime<Utc>, Error> {
    let update = Query::update()
        .table(TABLE)
        .value("state", "consumed")
        .cond_where(bound(site, requester, id, purpose))
        .and_where(Expr::col("state").eq("approved"))
        .and_where(Expr::col("approver_id").eq(approval.0))
        .and_where(Expr::col("approving_passkey_id").eq(approval.1))
        .returning_col("expires_at")
        .take();
    let expiry = query_tx!(tx, update, query_scalar_with, fetch_optional)?;
    live(expiry)
}

pub(super) async fn decide(
    tx: &mut Transaction<'_>,
    site: &Pairing<'_>,
    review: &Review,
    key: Option<Uuid>,
    caller: &Session,
) -> Result<(), Error> {
    let update = Query::update()
        .table(TABLE)
        .value("state", if key.is_some() { "approved" } else { "denied" })
        .value("approver_id", key.map(|_| caller.id))
        .value("approving_passkey_id", key)
        .cond_where(scoped(site))
        .and_where(Expr::col("id").eq(review.id))
        .and_where(Expr::col("purpose").eq(review.purpose.name()))
        .and_where(Expr::col("state").eq("pending"))
        .returning_col("expires_at")
        .take();
    let expiry = query_tx!(tx, update, query_scalar_with, fetch_optional)?;
    // Recheck both deadlines after any wait on the request row. Refusal
    // rolls back the tentative decision.
    live(expiry)?;
    if caller.expired() {
        return Err(Error::Denied);
    }
    Ok(())
}

pub(super) fn live(expiry: Option<DateTime<Utc>>) -> Result<DateTime<Utc>, Error> {
    expiry
        .filter(|until| *until > request_time())
        .ok_or(Error::Unavailable)
}
