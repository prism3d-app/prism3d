//! The printer fence alone can overtake queued polls. Wait for a prefix
//! without the fence, then verify it under the same fence as binding edits.

use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    machines::dispatch_v1::MachineBinding,
    observations::{
        measurements_v1::WriteError,
        printer_v1::{PollDelivery, PollReceipt, PollSession, PrinterGraphs, Reply},
    },
};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use super::{Connection, Observed, Poll, Sessions};
use crate::{database::Pool, printers::store};

pub(super) struct Delivery {
    session: PollSession,
    pub(super) owner: Arc<Observed>,
    pool: Pool,
    offered: Mutex<Offered>,
    // Only the writer holds the sender. Its exit also wakes blocked readers.
    completed: watch::Receiver<u64>,
}

#[derive(Default)]
struct Offered {
    accepted: u64,
    // A new writer cannot vouch for its predecessor's backlog or losses,
    // even when a stop and resume kept the same saved revision.
    first: Option<DateTime<Utc>>,
    // Fail closed for every window that might include a loss. A later
    // successful write, possibly for an older poll, cannot erase it.
    last_loss: Option<DateTime<Utc>>,
}

impl Delivery {
    pub(super) fn new(
        owner: Arc<Observed>,
        pool: Pool,
        completed: watch::Receiver<u64>,
    ) -> Arc<Self> {
        // Reject overlap with any earlier writer even if this host's clock
        // moved backward. Include rejected and still-queued polls.
        let offered = Offered {
            last_loss: owner.offered_through(),
            ..Offered::default()
        };
        Arc::new(Self {
            session: Uuid::new_v4().into(),
            owner,
            pool,
            offered: Mutex::new(offered),
            completed,
        })
    }

    pub(super) fn offer(
        &self,
        sender: &mpsc::Sender<Poll>,
        poll: Poll,
    ) -> Result<(), mpsc::error::TrySendError<Poll>> {
        let mut offered = self.offered.lock().expect("printer poll delivery");
        let at = poll.at;
        offered.first.get_or_insert(at);
        let result = sender.try_send(poll);
        if result.is_ok() {
            offered.accepted += 1;
        } else {
            offered.last_loss = offered.last_loss.max(Some(at));
        }
        result
    }

    pub(super) async fn submit(&self, printer: &Connection, poll: Poll) {
        let at = poll.at;
        if !self.owner.submit(&self.pool, printer, poll).await {
            let mut offered = self.offered.lock().expect("printer poll delivery");
            offered.last_loss = offered.last_loss.max(Some(at));
        }
    }

    fn accepted(&self, from: DateTime<Utc>) -> Result<u64, WriteError> {
        let offered = self.offered.lock().expect("printer poll delivery");
        if offered.first.is_none_or(|first| from < first)
            || offered.last_loss.is_some_and(|loss| loss >= from)
        {
            return Err(WriteError::Conflict);
        }
        Ok(offered.accepted)
    }
}

impl Sessions {
    fn delivery(&self, target: MachineBinding) -> Result<Arc<Delivery>, WriteError> {
        let tasks = self.tasks.lock().expect("printer sessions");
        let handle = tasks
            .get(&target.machine.into())
            .filter(|h| h.revision == Uuid::from(target.revision) && !h.task.is_finished())
            .ok_or(WriteError::StaleSource)?;
        self.workers
            .0
            .lock()
            .expect("history workers")
            .deliveries
            .get(&handle.task.id())
            .and_then(Weak::upgrade)
            .ok_or(WriteError::Unavailable)
    }

    async fn settled(
        &self,
        target: MachineBinding,
        destination: Arc<dyn PrinterGraphs>,
        from: DateTime<Utc>,
    ) -> Result<PollReceipt, WriteError> {
        let delivery = self.delivery(target)?;
        if !delivery.owner.delivers_to(&destination) {
            return Err(WriteError::Forbidden);
        }
        let accepted = delivery.accepted(from)?;
        let mut completed = delivery.completed.clone();
        completed
            .wait_for(|&count| count >= accepted)
            .await
            .map_err(|_writer_stopped| WriteError::Unavailable)?;
        let id = target.machine.into();
        let _guard = self.history_fence(id).await;
        let saved = store::session_is_current(&delivery.pool, id, target.revision.into())
            .await
            .map_err(|error| {
                tracing::warn!(%error, "could not verify printer history binding");
                WriteError::Unavailable
            })?;
        if !saved || !Arc::ptr_eq(&delivery, &self.delivery(target)?) {
            return Err(WriteError::StaleSource);
        }
        let delivered = *completed.borrow();
        if completed.has_changed().is_err() || delivered != delivery.accepted(from)? {
            return Err(WriteError::Conflict);
        }
        Ok(PollReceipt {
            session: delivery.session,
            delivered,
        })
    }
}

impl PollDelivery for Sessions {
    fn settle(
        &self,
        target: MachineBinding,
        destination: Arc<dyn PrinterGraphs>,
        from: DateTime<Utc>,
    ) -> Reply<'_, PollReceipt, WriteError> {
        // Bound the release's wait, including the fence and saved-binding
        // read. A timeout must never cancel the independently owned commit.
        const SETTLEMENT: Duration = Duration::from_secs(30);
        Box::pin(async move {
            tokio::time::timeout(SETTLEMENT, self.settled(target, destination, from))
                .await
                .map_err(|_elapsed| WriteError::Unavailable)?
        })
    }
}
