//! Photo evidence never survives the session or enters the durable outbox.
//! The existing camera relay supplies a fresh still, or #7 supplies the exact
//! run's existing finish photo. Neither source can delay the printer session.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use bytes::Bytes;
use prism3d_contracts::host::notification_attachments_v1::MAX_JPEG_BYTES;
use sqlx::types::chrono::{DateTime, Utc};
use tokio::time::{Instant, timeout};
use uuid::Uuid;

use super::store::{self, Pending};
use crate::{
    database::Pool,
    printers::{Cameras, camera, finish_photo::Candidate},
};

// A late job alert keeps its text but never opens a camera later in the print.
const EVENT_WINDOW: Duration = Duration::from_secs(10);
const CAPTURE_WAIT: Duration = Duration::from_secs(4);

#[derive(Clone, Default)]
pub(in crate::printers) struct Photos {
    seen: Arc<Mutex<HashMap<Uuid, Seen>>>,
    pub(in crate::printers) plate_checks: super::plate::Checks,
}

#[derive(Clone)]
struct Seen {
    job: Uuid,
    since: DateTime<Utc>,
    last: Instant,
    finish: Option<(Uuid, Bytes)>,
}

impl Photos {
    pub(in crate::printers) fn forget(&self, printer: Uuid) {
        self.seen
            .lock()
            .expect("printer alert photo observations")
            .remove(&printer);
    }

    pub(in crate::printers) fn observe(
        &self,
        printer: Uuid,
        job: Uuid,
        at: DateTime<Utc>,
        candidate: Option<&Candidate>,
    ) {
        let mut saved = self.seen.lock().expect("printer alert photo observations");
        let seen = saved.entry(printer).or_insert_with(|| Seen::new(job, at));
        if seen.job != job {
            *seen = Seen::new(job, at);
        }
        seen.last = Instant::now();
        if let Some(candidate) = candidate.filter(|candidate| candidate.alert_job == Some(job))
            && let Some(jpeg) = candidate.image.jpeg()
        {
            seen.finish = Some((candidate.revision, jpeg));
        }
    }

    fn witness(&self, printer: Uuid, pending: &Pending) -> Option<Seen> {
        let saved = self.seen.lock().expect("printer alert photo observations");
        let seen = saved.get(&printer)?;
        let age = (Utc::now() - pending.queued_at).to_std().ok()?;
        (Some(seen.job) == pending.job_id
            && seen.since <= pending.queued_at
            && seen.last.elapsed() <= EVENT_WINDOW
            && age <= EVENT_WINDOW)
            .then(|| seen.clone())
    }

    pub(super) fn live_job(&self, printer: Uuid, job: Uuid) -> bool {
        self.seen
            .lock()
            .expect("printer alert photo observations")
            .get(&printer)
            .is_some_and(|seen| seen.job == job && seen.last.elapsed() <= EVENT_WINDOW)
    }

    async fn current(&self, pool: &Pool, pending: &Pending, revision: Uuid) -> Option<Uuid> {
        let printer = match store::photo_printer(pool, pending, revision).await {
            Ok(printer) => printer?,
            Err(error) => {
                tracing::warn!(%error, "could not verify printer alert camera");
                return None;
            }
        };
        self.witness(printer, pending)?;
        Some(printer)
    }

    pub(super) async fn capture(
        &self,
        pool: &Pool,
        cameras: &Cameras,
        pending: &Pending,
    ) -> Option<Bytes> {
        let revision = pending.still_revision?;
        let result = timeout(CAPTURE_WAIT, async {
            let printer = self.current(pool, pending, revision).await?;
            if pending.finish_photo {
                let (saved_revision, jpeg) = self.witness(printer, pending)?.finish?;
                (saved_revision == revision).then_some(jpeg)
            } else {
                camera::fresh_frame(pool, cameras, printer, revision, None).await
            }
        })
        .await
        .ok()
        .flatten();
        result.filter(|jpeg| jpeg.len() <= MAX_JPEG_BYTES)
    }

    /// Recheck just before dispatch, after any receipt or camera wait.
    pub(super) async fn still_current(&self, pool: &Pool, pending: &Pending) -> bool {
        let Some(revision) = pending.still_revision else {
            return false;
        };
        timeout(CAPTURE_WAIT, self.current(pool, pending, revision))
            .await
            .is_ok_and(|printer| printer.is_some())
    }
}

impl Seen {
    fn new(job: Uuid, since: DateTime<Utc>) -> Self {
        Self {
            job,
            since,
            last: Instant::now(),
            finish: None,
        }
    }
}
