use prism3d_host_db::{Transaction, query_tx};
use sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement};
use uuid::Uuid;

use crate::database::lock;
use crate::hosted_approval::{ServerTime, VerifiedApproval, links::Identity};

const LINKS: &str = "hosted_identity_links";

pub(super) struct LinkedGrant {
    pub profile: Uuid,
    pub version: i64,
    pub link: Uuid,
    needs_provider: bool,
}

impl LinkedGrant {
    pub(super) async fn record_provider(
        &self,
        tx: &mut Transaction<'_>,
        approval: &VerifiedApproval,
    ) -> sqlx::Result<()> {
        if self.needs_provider {
            let update = Query::update()
                .table(LINKS)
                .value("provider", approval.provider().as_str())
                .and_where(Expr::col("id").eq(self.link))
                .and_where(Expr::col("provider").is_null())
                .take();
            query_tx!(tx, update, query_with, execute)?;
        }
        Ok(())
    }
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
    started: ServerTime,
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
    if !Identity::verified(approval).allows(tx, started).await? {
        return Ok(None);
    }
    let mut link = link_for(approval, "id");
    link.column("provider")
        .and_where(Expr::col("profile_id").eq(profile));
    lock(&mut link, tx.engine(), LockType::Share);
    let link: Option<(Uuid, Option<String>)> = query_tx!(tx, link, query_as_with, fetch_optional)?;
    Ok(link.map(|(link, provider)| LinkedGrant {
        profile,
        version,
        link,
        needs_provider: provider.is_none(),
    }))
}
