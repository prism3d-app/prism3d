//! Fixed windows shared by all Host processes. Charge the installation
//! before creating any bucket selected by a browser. Unknown codes never
//! allocate their own buckets.

use chrono::{Duration, Utc};
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, OnConflict, Query};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{LIFETIME, Requester};

const TABLE: &str = "browser_pairing_limits";
const MINUTE: Duration = Duration::minutes(1);
const STARTS: i32 = 60;
const PER_BROWSER: i32 = 5;
const LOOKUPS: i32 = 120;
const PER_PROFILE: i32 = 10;
const PER_CHALLENGE: i32 = 5;
const POLLS: i32 = 90;

pub(super) async fn start(
    tx: &mut Transaction<'_>,
    installation: Uuid,
    requester: &Requester,
) -> sqlx::Result<bool> {
    prune(tx).await?;
    Ok(
        charge(tx, b"start", installation.as_bytes(), STARTS, MINUTE).await?
            && charge(tx, b"requester", &requester.browser, PER_BROWSER, MINUTE).await?,
    )
}

pub(super) async fn lookup(
    tx: &mut Transaction<'_>,
    installation: Uuid,
    profile: Uuid,
) -> sqlx::Result<bool> {
    prune(tx).await?;
    Ok(
        charge(tx, b"lookup", installation.as_bytes(), LOOKUPS, MINUTE).await?
            && charge(tx, b"profile", profile.as_bytes(), PER_PROFILE, MINUTE).await?,
    )
}

pub(super) async fn challenge(tx: &mut Transaction<'_>, id: Uuid) -> sqlx::Result<bool> {
    charge(tx, b"challenge", id.as_bytes(), PER_CHALLENGE, LIFETIME).await
}

pub(super) async fn poll(tx: &mut Transaction<'_>, id: Uuid) -> sqlx::Result<bool> {
    prune(tx).await?;
    charge(tx, b"poll", id.as_bytes(), POLLS, MINUTE).await
}

async fn prune(tx: &mut Transaction<'_>) -> sqlx::Result<()> {
    let delete = Query::delete()
        .from_table(TABLE)
        .and_where(Expr::col("expires_at").lte(Utc::now()))
        .take();
    query_tx!(tx, delete, query_with, execute)?;
    Ok(())
}

async fn charge(
    tx: &mut Transaction<'_>,
    kind: &[u8],
    key: &[u8],
    limit: i32,
    window: Duration,
) -> sqlx::Result<bool> {
    let bucket = Sha256::new()
        .chain_update(b"prism3d:pairing:limit:")
        .chain_update(kind)
        .chain_update(key)
        .finalize();
    let attempts = Expr::col((TABLE, "attempts"));
    let upsert = Query::insert()
        .into_table(TABLE)
        .columns(["bucket", "attempts", "expires_at"])
        .values_panic([
            bucket.to_vec().into(),
            1.into(),
            (Utc::now() + window).into(),
        ])
        .on_conflict(
            OnConflict::column("bucket")
                .value("attempts", attempts.clone().add(1))
                .action_and_where(attempts.lt(limit))
                .to_owned(),
        )
        .take();
    Ok(query_tx!(tx, upsert, query_with, execute)?.rows_affected() == 1)
}
