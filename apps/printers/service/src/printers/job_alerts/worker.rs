//! The only sender. Host keeps the definitive receipt; a cancelled task
//! cannot turn a previous claim into permission for another attempt.

use std::{sync::Arc, time::Duration};

use bytes::Bytes;
use futures::future::join_all;
use prism3d_contracts::host::{
    notification_attachments_v1::Photo,
    notifications_v1::{ActionId, Content, Destination, Error, Receipt},
};
use tokio::sync::OnceCell;

use super::{Sender, photo::Photos, store};
use crate::database::Pool;
use crate::printers::Cameras;

// Poll the durable outbox, including on startup. Back off when an owner
// cannot read its store; never spin on an interrupted claim.
const POLL: Duration = Duration::from_secs(2);

pub(super) async fn run(pool: Pool, sender: Arc<Sender>, photos: Photos, cameras: Cameras) {
    let capture = Capture {
        photos: &photos,
        cameras: &cameras,
    };
    // A camera wait or a plate notification must not delay ordinary job text.
    // All lanes share the same claims and Host ledger.
    tokio::join!(
        lane(&pool, &sender, store::Lane::JobText, None),
        lane(&pool, &sender, store::Lane::JobPhoto, Some(&capture)),
        lane(&pool, &sender, store::Lane::Plate, Some(&capture)),
    );
}

async fn lane(pool: &Pool, sender: &Sender, lane: store::Lane, capture: Option<&Capture<'_>>) {
    loop {
        if let (store::Lane::Plate, Some(capture)) = (lane, capture) {
            capture.photos.plate_checks.expire();
        }
        let result = match store::next_batch(pool, Some(lane)).await {
            Ok(rows) => dispatch(pool, sender, &rows, capture).await,
            Err(error) => Err(error),
        };
        match result {
            Ok(true) => continue,
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, "could not process job alerts"),
        }
        tokio::time::sleep(POLL).await;
    }
}

#[cfg(test)]
pub(super) async fn drain_one(pool: &Pool, sender: &Sender) -> sqlx::Result<bool> {
    let pending = store::next(pool).await?;
    dispatch(pool, sender, &pending, None).await
}

pub(super) struct Capture<'a> {
    pub(super) photos: &'a Photos,
    pub(super) cameras: &'a Cameras,
}

type AttemptResult = sqlx::Result<Option<Result<Receipt, Error>>>;

pub(super) async fn dispatch(
    pool: &Pool,
    sender: &Sender,
    pending: &[store::Pending],
    capture: Option<&Capture<'_>>,
) -> sqlx::Result<bool> {
    // A slow provider can't delay fan-out to the others. The event's
    // recipients were bounded at enqueue, and Host bounds each attempt.
    let still = OnceCell::new();
    let results = join_all(
        pending
            .iter()
            .map(|row| row.process(pool, sender, capture, &still)),
    )
    .await;
    let mut drained = !results.is_empty();
    for result in results {
        drained &= result?;
    }
    Ok(drained)
}

impl store::Pending {
    async fn process(
        &self,
        pool: &Pool,
        sender: &Sender,
        capture: Option<&Capture<'_>>,
        still: &OnceCell<Option<Bytes>>,
    ) -> sqlx::Result<bool> {
        let action = self.event_id.into();
        let destination = Destination {
            id: self.destination_id.into(),
            revision: self.revision.into(),
        };
        let Some(result) = reconcile_attempt(sender, action, destination, self.claimed, || {
            self.attempt(pool, sender, destination, capture, still)
        })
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

    async fn attempt(
        &self,
        pool: &Pool,
        sender: &Sender,
        destination: Destination,
        capture: Option<&Capture<'_>>,
        still: &OnceCell<Option<Bytes>>,
    ) -> AttemptResult {
        if self.job_id.is_none() {
            let Some(capture) = capture else {
                self.cancel(pool).await?;
                return Ok(None);
            };
            let Some(authorized) = capture
                .photos
                .plate_checks
                .authorize(pool, capture.photos, self, destination)
                .await?
            else {
                return Ok(None);
            };
            return Ok(Some(
                self.deliver(sender, destination, authorized.jpeg.as_deref())
                    .await,
            ));
        }
        let jpeg = match capture {
            Some(capture) => still
                .get_or_init(|| capture.photos.capture(pool, capture.cameras, self))
                .await
                .as_deref(),
            None => None,
        };
        if !self.claim(pool).await? {
            return Ok(None);
        }
        let jpeg = match (capture, jpeg) {
            (Some(capture), Some(jpeg)) if capture.photos.still_current(pool, self).await => {
                Some(jpeg)
            }
            _ => None,
        };
        Ok(Some(self.deliver(sender, destination, jpeg).await))
    }

    async fn deliver(
        &self,
        sender: &Sender,
        destination: Destination,
        jpeg: Option<&[u8]>,
    ) -> Result<Receipt, Error> {
        let action = self.event_id.into();
        match jpeg {
            Some(jpeg) => {
                sender
                    .host
                    .deliver_with_photo(
                        &sender.grant,
                        action,
                        destination,
                        &self.message,
                        Photo::OptedInJpeg(jpeg),
                    )
                    .await
            }
            None => {
                sender
                    .host
                    .deliver(
                        &sender.grant,
                        action,
                        destination,
                        Content::Printer(&self.message),
                    )
                    .await
            }
        }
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
    reconcile_attempt(sender, action, destination, claimed, async || {
        if !claim().await? {
            return Ok(None);
        }
        Ok(Some(
            sender
                .host
                .deliver(
                    &sender.grant,
                    action,
                    destination,
                    Content::Printer(message),
                )
                .await,
        ))
    })
    .await
}

async fn reconcile_attempt(
    sender: &Sender,
    action: ActionId,
    destination: Destination,
    claimed: bool,
    attempt: impl AsyncFnOnce() -> sqlx::Result<Option<Result<Receipt, Error>>>,
) -> sqlx::Result<Option<Result<Receipt, Error>>> {
    let result = match sender
        .host
        .receipt(&sender.grant, action, destination)
        .await
    {
        Ok(Some(receipt)) => Ok(receipt),
        Ok(None) if claimed => Ok(Receipt::Uncertain),
        Ok(None) => return attempt().await,
        Err(error) => Err(error),
    };
    Ok(Some(result))
}
