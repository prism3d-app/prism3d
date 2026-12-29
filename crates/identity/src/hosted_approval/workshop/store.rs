use chrono::{DateTime, Utc};
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement};
use uuid::Uuid;

use super::{ApprovalError, ApprovalRequest, CompletionError, ResultId};
use crate::database::lock;
use crate::hosted_approval::VerifiedApproval;

const LINKS: &str = "hosted_identity_links";
const OUTCOMES: &str = "hosted_approval_outcomes";

pub(super) struct LinkedGrant {
    pub profile: Uuid,
    pub version: i64,
    pub link: Uuid,
}

fn link_for(approval: &VerifiedApproval, column: &'static str) -> SelectStatement {
    Query::select()
        .column(column)
        .from(LINKS)
        .and_where(Expr::col("registration_id").eq(approval.installation().uuid()))
        .and_where(Expr::col("issuer").eq(approval.issuer()))
        .and_where(Expr::col("subject").eq(approval.subject().0))
        .take()
}

pub(super) async fn lock_linked(
    tx: &mut Transaction<'_>,
    approval: &VerifiedApproval,
) -> sqlx::Result<Option<LinkedGrant>> {
    // Find a candidate without a lock, then hold the profile first. A
    // concurrent link or roster change cannot escape the second check.
    let lookup = link_for(approval, "profile_id");
    let Some(profile) = query_tx!(tx, lookup, query_scalar_with, fetch_optional)? else {
        return Ok(None);
    };
    let mut grant = Query::select()
        .column("access_version")
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .and_where(Expr::col("suspended").not())
        .take();
    lock(&mut grant, tx.engine(), LockType::Share);
    let Some(version) = query_tx!(tx, grant, query_scalar_with, fetch_optional)? else {
        return Ok(None);
    };
    let mut link = link_for(approval, "id");
    link.and_where(Expr::col("profile_id").eq(profile));
    lock(&mut link, tx.engine(), LockType::Share);
    let link: Option<Uuid> = query_tx!(tx, link, query_scalar_with, fetch_optional)?;
    Ok(link.map(|link| LinkedGrant {
        profile,
        version,
        link,
    }))
}

pub(super) struct Intent<'a> {
    pub scope: Uuid,
    pub request: &'a ApprovalRequest,
    pub digest: [u8; 32],
}

impl Intent<'_> {
    pub async fn save(
        &self,
        tx: &mut Transaction<'_>,
        now: DateTime<Utc>,
    ) -> Result<(), CompletionError> {
        let registration = self.request.installation().uuid();
        let expiry = i64::try_from(self.request.expires_at().unix_seconds())
            .ok()
            .and_then(|seconds| DateTime::from_timestamp(seconds, 0))
            .ok_or(ApprovalError::Expired)?;
        let prune = Query::delete()
            .from_table(OUTCOMES)
            .and_where(Expr::col("local_scope").eq(self.scope))
            .and_where(Expr::col("registration_id").eq(registration))
            .and_where(Expr::col("expires_at").lte(now))
            .take();
        query_tx!(tx, prune, query_with, execute)?;
        let insert = Query::insert()
            .into_table(OUTCOMES)
            .columns([
                "local_scope",
                "registration_id",
                "request_id",
                "intent_digest",
                "state",
                "expires_at",
            ])
            .values_panic([
                self.scope.into(),
                registration.into(),
                self.request.id().uuid().into(),
                self.digest.to_vec().into(),
                "pending".into(),
                expiry.into(),
            ])
            .take();
        query_tx!(tx, insert, query_with, execute)?;
        Ok(())
    }

    /// A single conditional write races cancellation against consumption.
    /// The result's unique ID also fences replay across distinct requests.
    pub async fn transition(
        &self,
        tx: &mut Transaction<'_>,
        result: Option<ResultId>,
        now: DateTime<Utc>,
    ) -> Result<(), CompletionError> {
        let state = if result.is_some() {
            "completed"
        } else {
            "cancelled"
        };
        let transition = Query::update()
            .table(OUTCOMES)
            .value("state", state)
            .value("result_id", result.map(|id| id.0))
            .and_where(Expr::col("local_scope").eq(self.scope))
            .and_where(Expr::col("registration_id").eq(self.request.installation().uuid()))
            .and_where(Expr::col("request_id").eq(self.request.id().uuid()))
            .and_where(Expr::col("intent_digest").eq(self.digest.to_vec()))
            .and_where(Expr::col("state").eq("pending"))
            .and_where(Expr::col("expires_at").gt(now))
            .take();
        match query_tx!(tx, transition, query_with, execute) {
            Ok(update) if update.rows_affected() == 1 => Ok(()),
            Ok(_) => Err(ApprovalError::Ended.into()),
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => {
                Err(ApprovalError::Ended.into())
            }
            Err(error) => Err(error.into()),
        }
    }
}
