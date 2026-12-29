//! Workshop-local intent and the single terminal outcome for an approval.

use chrono::{DateTime, Utc};
use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, Query};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{ApprovalError, ApprovalRequest, HostedApprovals, PendingApproval, ResultId};
use crate::browser_sessions::Mode;

const OUTCOMES: &str = "hosted_approval_outcomes";

pub(super) struct Intent<'a> {
    scope: Uuid,
    request: &'a ApprovalRequest,
    digest: [u8; 32],
}

impl<'a> Intent<'a> {
    pub(super) fn new(
        scope: Uuid,
        pending: &'a PendingApproval,
        mode: Mode,
        client: &HostedApprovals,
    ) -> Self {
        let mode = match mode {
            Mode::Personal => b'p',
            Mode::Shared => b's',
        };
        // Origin and issuer are canonical URL strings without newlines.
        let digest = Sha256::new()
            .chain_update(pending.binding_digest())
            .chain_update([mode])
            .chain_update(client.origin.as_str())
            .chain_update(b"\n")
            .chain_update(client.broker.issuer())
            .finalize()
            .into();
        Self {
            scope,
            request: pending.request(),
            digest,
        }
    }

    pub(super) fn bind(mut self, local_operation: [u8; 32]) -> Self {
        self.digest = Sha256::new()
            .chain_update(self.digest)
            .chain_update(local_operation)
            .finalize()
            .into();
        self
    }

    pub(super) fn expiry(&self) -> Result<DateTime<Utc>, ApprovalError> {
        i64::try_from(self.request.expires_at().unix_seconds())
            .ok()
            .and_then(|seconds| DateTime::from_timestamp(seconds, 0))
            .ok_or(ApprovalError::Expired)
    }

    pub(super) async fn save(
        &self,
        tx: &mut Transaction<'_>,
        now: DateTime<Utc>,
        expiry: DateTime<Utc>,
    ) -> sqlx::Result<()> {
        let registration = self.request.installation().uuid();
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
    pub(super) async fn transition(
        &self,
        tx: &mut Transaction<'_>,
        result: Option<ResultId>,
        now: DateTime<Utc>,
    ) -> sqlx::Result<bool> {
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
            Ok(update) => Ok(update.rows_affected() == 1),
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => Ok(false),
            Err(error) => Err(error),
        }
    }
}
