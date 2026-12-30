use chrono::{DateTime, Utc};
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, LockType, OnConflict, PostgresQueryBuilder, Query};
use sea_query_sqlx::SqlxBinder;
use sha2::{Digest, Sha256};
use sqlx::AssertSqlSafe;
use uuid::Uuid;

use super::request::APPROVAL_WINDOW;
use super::{ServerTime, VerifiedApproval, server_time};
use crate::database::lock;

const CUTOFFS: &str = "hosted_link_cutoffs";

/// Serialize changes before taking either credential lock: two browsers on
/// the same profile can each prove with the other's sign-in key.
pub(super) async fn lock_profile(tx: &mut Transaction<'_>, profile: Uuid) -> sqlx::Result<()> {
    let mut select = Query::select()
        .column("id")
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .take();
    lock(&mut select, tx.engine(), LockType::Update);
    query_tx!(tx, select, query_with, execute)?;
    Ok(())
}

#[derive(sqlx::FromRow)]
pub(super) struct Identity {
    pub registration_id: Uuid,
    pub issuer: String,
    pub subject: Uuid,
}

impl Identity {
    pub(super) fn verified(approval: &VerifiedApproval) -> Self {
        Self {
            registration_id: approval.installation().uuid(),
            issuer: approval.issuer().into(),
            subject: approval.subject().0,
        }
    }

    fn digest(&self) -> [u8; 32] {
        Sha256::new()
            .chain_update(b"prism3d:hosted-link-cutoff:v1")
            .chain_update(self.registration_id.as_bytes())
            .chain_update(self.subject.as_bytes())
            .chain_update(self.issuer.as_bytes())
            .finalize()
            .into()
    }

    /// Lock after the local profile and before reading or changing this link.
    /// SQLite callers already hold the writer; PostgreSQL must also serialize
    /// a subject for which the hosted-link row was deleted or not yet created.
    pub(super) async fn lock(&self, tx: &mut Transaction<'_>) -> sqlx::Result<()> {
        let Transaction::Postgres(db) = tx else {
            return Ok(());
        };
        let digest = self.digest();
        let (key, _) = digest
            .split_first_chunk::<8>()
            .expect("fixed digest length");
        let lock = Query::select()
            .expr(Expr::cust_with_expr(
                "pg_advisory_xact_lock($1)",
                Expr::val(i64::from_be_bytes(*key)),
            ))
            .take();
        let (sql, args) = lock.build_sqlx(PostgresQueryBuilder);
        sqlx::query_with(AssertSqlSafe(sql), args)
            .execute(&mut **db)
            .await?;
        Ok(())
    }

    pub(super) async fn allows(
        &self,
        tx: &mut Transaction<'_>,
        started: ServerTime,
    ) -> sqlx::Result<bool> {
        self.lock(tx).await?;
        let select = Query::select()
            .column("revoked_at")
            .from(CUTOFFS)
            .and_where(Expr::col("identity_digest").eq(self.digest().to_vec()))
            .take();
        let cutoff: Option<DateTime<Utc>> =
            query_tx!(tx, select, query_scalar_with, fetch_optional)?;
        // The signed request clock is in seconds. Refuse ambiguous same-second
        // approvals as well as ones that definitely started before disconnect.
        Ok(cutoff.is_none_or(|cutoff| started > server_time(cutoff)))
    }

    /// Record only the opaque identity and time, never a profile association.
    /// Keep the cutoff through the entire window of any affected request.
    pub(super) async fn record_cutoff(
        &self,
        tx: &mut Transaction<'_>,
        now: DateTime<Utc>,
    ) -> sqlx::Result<()> {
        let upsert = Query::insert()
            .into_table(CUTOFFS)
            .columns(["identity_digest", "revoked_at"])
            .values_panic([self.digest().to_vec().into(), now.into()])
            .on_conflict(
                OnConflict::column("identity_digest")
                    .update_column("revoked_at")
                    .to_owned(),
            )
            .take();
        query_tx!(tx, upsert, query_with, execute)?;
        Ok(())
    }
}

/// The caller holds the profile for update, so its set of links is stable
/// through commit. Pending sign-ins have no local profile yet: fence each
/// exact identity before the grant changes hands or its links cascade away.
pub(crate) async fn retire_profile_approvals(
    tx: &mut Transaction<'_>,
    profile: Uuid,
) -> sqlx::Result<()> {
    let select = Query::select()
        .columns(["registration_id", "issuer", "subject"])
        .from("hosted_identity_links")
        .and_where(Expr::col("profile_id").eq(profile))
        .take();
    let mut identities: Vec<Identity> = query_tx!(tx, select, query_as_with, fetch_all)?;
    if identities.is_empty() {
        return Ok(());
    }
    prune_cutoffs(tx, Utc::now()).await?;
    // As for disconnect, take subject locks after the profile. Order by
    // the lock key and sample one cutoff only after all waits have ended.
    identities.sort_unstable_by_key(Identity::digest);
    for identity in &identities {
        identity.lock(tx).await?;
    }
    let now = Utc::now();
    for identity in identities {
        identity.record_cutoff(tx, now).await?;
    }
    Ok(())
}

/// Prune only strictly older history. No approval made at or before this
/// boundary can still be live, even at the second-granularity deadline.
pub(super) async fn prune_cutoffs(
    tx: &mut Transaction<'_>,
    now: DateTime<Utc>,
) -> sqlx::Result<()> {
    let lifetime = chrono::Duration::from_std(APPROVAL_WINDOW).expect("bounded approval window");
    let prune = Query::delete()
        .from_table(CUTOFFS)
        .and_where(Expr::col("revoked_at").lt(now - lifetime))
        .take();
    query_tx!(tx, prune, query_with, execute)?;
    Ok(())
}

/// Insert only a new link. The unique identity key resolves competing links
/// without ever locating or updating the other account.
pub(super) async fn insert(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    approval: &VerifiedApproval,
    started: ServerTime,
) -> sqlx::Result<Option<Uuid>> {
    if !Identity::verified(approval).allows(tx, started).await? {
        return Ok(None);
    }
    let link = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("hosted_identity_links")
        .columns([
            "id",
            "registration_id",
            "issuer",
            "subject",
            "profile_id",
            "provider",
        ])
        .values_panic([
            link.into(),
            approval.installation().uuid().into(),
            approval.issuer().into(),
            approval.subject().0.into(),
            profile.into(),
            approval.provider().as_str().into(),
        ])
        .on_conflict(
            OnConflict::columns(["registration_id", "issuer", "subject"])
                .do_nothing()
                .to_owned(),
        )
        .take();
    let inserted = query_tx!(tx, insert, query_with, execute)?;
    Ok((inserted.rows_affected() == 1).then_some(link))
}
