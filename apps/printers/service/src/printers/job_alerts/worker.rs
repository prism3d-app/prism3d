//! The only sender. Host keeps the definitive receipt; a cancelled task
//! cannot turn a previous claim into permission for another attempt.

use std::{sync::Arc, time::Duration};

use futures::future::join_all;
use prism3d_contracts::host::notifications_v1::{ActionId, Content, Destination, Error, Receipt};

use super::{Sender, store};
use crate::database::Pool;

// Poll the durable outbox, including on startup. Back off when an owner
// cannot read its store; never spin on an interrupted claim.
const POLL: Duration = Duration::from_secs(2);

pub(super) async fn run(pool: Pool, sender: Arc<Sender>) {
    loop {
        match drain_one(&pool, &sender).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, "could not process job alerts"),
        }
        tokio::time::sleep(POLL).await;
    }
}

pub(super) async fn drain_one(pool: &Pool, sender: &Sender) -> sqlx::Result<bool> {
    let pending = store::next(pool).await?;
    // A slow provider can't delay fan-out to the others. The event's
    // recipients were bounded at enqueue, and Host bounds each attempt.
    let results = join_all(pending.iter().map(|row| row.process(pool, sender))).await;
    let mut drained = !results.is_empty();
    for result in results {
        drained &= result?;
    }
    Ok(drained)
}

impl store::Pending {
    async fn process(&self, pool: &Pool, sender: &Sender) -> sqlx::Result<bool> {
        let action = self.event_id.into();
        let destination = Destination {
            id: self.destination_id.into(),
            revision: self.revision.into(),
        };
        let Some(result) = reconcile(
            sender,
            action,
            destination,
            &self.message,
            self.claimed,
            || self.claim(pool),
        )
        .await?
        else {
            return Ok(true);
        };
        if result != Ok(Receipt::Delivered) {
            tracing::warn!(event = %self.event_id, destination = %self.destination_id, ?result,
                "job notification not confirmed");
        }
        if result == Err(Error::Unavailable) {
            // After a lost reply only receipt lookup may run again, even
            // when the original claim never reached Host.
            return Ok(false);
        }
        self.retire(pool).await?;
        Ok(true)
    }
}

/// One text attempt through the existing Host contract. A surviving claim
/// can only look up the original action; absence is not permission to resend.
pub(crate) async fn reconcile(
    sender: &Sender,
    action: ActionId,
    destination: Destination,
    message: &str,
    claimed: bool,
    claim: impl AsyncFnOnce() -> sqlx::Result<bool>,
) -> sqlx::Result<Option<Result<Receipt, Error>>> {
    let host = &sender.host;
    let grant = &sender.grant;
    let result = match host.receipt(grant, action, destination).await {
        Ok(Some(receipt)) => Ok(receipt),
        Ok(None) if claimed => Ok(Receipt::Uncertain),
        Ok(None) => {
            if !claim().await? {
                return Ok(None);
            }
            host.deliver(grant, action, destination, Content::Printer(message))
                .await
        }
        Err(error) => Err(error),
    };
    Ok(Some(result))
}
