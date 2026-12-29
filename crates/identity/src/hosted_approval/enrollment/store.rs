use prism3d_host_db::{Transaction, query_tx};
use sea_query::{OnConflict, Query};
use uuid::Uuid;

use crate::hosted_approval::VerifiedApproval;

/// Insert only a new link. The unique identity key resolves competing signups
/// without ever locating or updating an existing account.
pub(super) async fn insert_link(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    approval: &VerifiedApproval,
) -> sqlx::Result<Option<Uuid>> {
    let link = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("hosted_identity_links")
        .columns(["id", "registration_id", "issuer", "subject", "profile_id"])
        .values_panic([
            link.into(),
            approval.installation().uuid().into(),
            approval.issuer().into(),
            approval.subject().0.into(),
            profile.into(),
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
