//! The only sender. Host keeps the definitive receipt; a cancelled task
//! cannot turn a previous claim into permission for another attempt.

use std::{sync::Arc, time::Duration};

use futures::future::join_all;
use prism3d_contracts::host::notifications_v1::{Content, Destination, Error, Receipt};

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
        let host = &sender.host;
        let grant = &sender.grant;
        let action = self.event_id.into();
        let destination = Destination {
            id: self.destination_id.into(),
            revision: self.revision.into(),
        };
        // Check even fresh work before claiming. If Host cannot verify
        // its ledger yet, leave it eligible for a later pass.
        let result = match host.receipt(grant, action, destination).await {
            Ok(Some(receipt)) => Ok(receipt),
            Ok(None) if self.claimed => Ok(Receipt::Uncertain),
            Ok(None) => {
                if !self.claim(pool).await? {
                    return Ok(true);
                }
                host.deliver(grant, action, destination, Content::Printer(&self.message))
                    .await
            }
            Err(error) => Err(error),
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
