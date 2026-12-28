//! A durable alert row alone never makes a plate check replayable. Its
//! short-lived, single-use send evidence remains in this runtime only.

mod scope;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::http::HeaderMap;
use bytes::Bytes;
use prism3d_contracts::host::{
    notification_attachments_v1::MAX_JPEG_BYTES, notifications_v1::Destination,
};
use tokio::time::Instant;
use uuid::Uuid;

use super::{photo::Photos, render, store};
use crate::{
    app::AppState,
    database::Pool,
    permissions::{Access, Action, GrantHold, SessionCaller},
};
use scope::{Scope, Trigger};

const LIVE_FOR: Duration = Duration::from_secs(10);
const MAX_CHECKS: usize = 16;

#[derive(Clone, Default)]
pub(in crate::printers) struct Checks(Arc<Mutex<HashMap<Uuid, Held>>>);

pub(in crate::printers) struct Intent {
    scope: Scope,
    origin: Origin,
    policy: Uuid,
}

enum Origin {
    Manual(SessionCaller, Access),
    Bambu { binding: Uuid, job: Uuid },
}

impl Origin {
    fn trigger(&self) -> Trigger {
        match self {
            Self::Manual(..) => Trigger::Manual,
            Self::Bambu { binding, job } => Trigger::Preparation {
                binding: *binding,
                job: *job,
            },
        }
    }

    /// Bambu relies on the preparation scope in Machines; a manual check also
    /// needs its original Host caller, not a fresh session or cached role.
    async fn hold(&self) -> sqlx::Result<Option<Option<GrantHold>>> {
        match self {
            Self::Manual(caller, expected) => Ok(caller
                .hold(Action::Administer)
                .await?
                .filter(|(access, _)| access == expected && access.is_admin())
                .map(|(_, hold)| Some(hold))),
            Self::Bambu { .. } => Ok(Some(None)),
        }
    }
}

struct Held {
    intent: Arc<Intent>,
    expires: Instant,
    jpeg: Option<Bytes>,
    remaining: Vec<(Destination, bool)>,
}

pub(super) struct Authorized {
    pub jpeg: Option<Bytes>,
}

impl Intent {
    pub(in crate::printers) async fn manual(
        state: &AppState,
        headers: &HeaderMap,
        printer: Uuid,
        calibration: Uuid,
        still: Uuid,
    ) -> sqlx::Result<Option<Self>> {
        if state.job_alerts.is_none() {
            return Ok(None);
        }
        let Some((caller, profile_id)) = state.identity.session(headers).await? else {
            return Ok(None);
        };
        let caller = SessionCaller {
            authority: state.identity.clone(),
            caller,
            profile_id,
        };
        let Some((access, hold)) = caller.hold(Action::Administer).await? else {
            return Ok(None);
        };
        drop(hold);
        Self::begin(
            &state.pool,
            printer,
            calibration,
            still,
            Origin::Manual(caller, access),
        )
        .await
    }

    pub(in crate::printers) async fn preparation(
        pool: &Pool,
        printer: Uuid,
        calibration: Uuid,
        still: Uuid,
        binding: Uuid,
        job: Uuid,
    ) -> sqlx::Result<Option<Self>> {
        Self::begin(
            pool,
            printer,
            calibration,
            still,
            Origin::Bambu { binding, job },
        )
        .await
    }

    async fn begin(
        pool: &Pool,
        printer: Uuid,
        calibration: Uuid,
        still: Uuid,
        origin: Origin,
    ) -> sqlx::Result<Option<Self>> {
        let saved = store::read(pool).await?;
        if !saved.plate_check_enabled || saved.destinations.is_empty() {
            return Ok(None);
        }
        let mut tx = pool.begin_read_committed().await?;
        let scope = Scope::read(&mut tx, printer, calibration, still, origin.trigger()).await?;
        tx.commit().await?;
        Ok(scope.map(|scope| Self {
            scope,
            origin,
            policy: saved.revision,
        }))
    }

    pub(in crate::printers) async fn enqueue(
        self,
        pool: &Pool,
        checks: &Checks,
        name: &str,
        jpeg: &[u8],
    ) -> sqlx::Result<()> {
        let Some(_hold) = self.origin.hold().await? else {
            return Ok(());
        };
        let mut tx = pool.begin_read_committed().await?;
        if !self.scope.current(&mut tx, self.origin.trigger()).await? {
            return Ok(());
        }
        let saved = store::locked_policy(&mut tx).await?;
        if saved.revision != self.policy || !saved.valid() {
            return Ok(());
        }
        let remaining = saved
            .destinations
            .iter()
            .map(|target| (target.destination(), saved.photos.contains(target)))
            .collect();
        let jpeg = (!saved.photos.is_empty() && jpeg.len() <= MAX_JPEG_BYTES)
            .then(|| Bytes::copy_from_slice(jpeg));
        let id = Uuid::new_v4();
        if !checks.hold(id, self, jpeg, remaining) {
            return Ok(());
        }
        store::Queued {
            id,
            job: None,
            message: &render(
                "{printer}: Possible plate obstruction. This check is advisory only.",
                name,
            ),
            terminal: true,
            still: None,
            finish: false,
        }
        .insert(&mut tx, &saved)
        .await?;
        tx.commit().await
    }

    // Order the send against permission, policy and equipment edits without
    // holding any of the fences across the Host delivery call.
    async fn claim(&self, pool: &Pool, row: &store::Pending) -> sqlx::Result<bool> {
        let Some(_hold) = self.origin.hold().await? else {
            return Ok(false);
        };
        let mut tx = pool.begin_read_committed().await?;
        let claimed = self.scope.current(&mut tx, self.origin.trigger()).await?
            && store::locked_policy(&mut tx).await?.revision == self.policy
            && row.claim_in(&mut tx).await?;
        tx.commit().await?;
        Ok(claimed)
    }
}

impl Checks {
    pub(super) fn expire(&self) {
        self.0
            .lock()
            .expect("plate alert evidence")
            .retain(|_, item| item.expires > Instant::now());
    }

    fn hold(
        &self,
        id: Uuid,
        intent: Intent,
        jpeg: Option<Bytes>,
        remaining: Vec<(Destination, bool)>,
    ) -> bool {
        let mut held = self.0.lock().expect("plate alert evidence");
        if held.len() >= MAX_CHECKS {
            return false;
        }
        held.insert(
            id,
            Held {
                intent: Arc::new(intent),
                expires: Instant::now() + LIVE_FOR,
                jpeg,
                remaining,
            },
        );
        true
    }

    fn intent(&self, id: Uuid) -> Option<Arc<Intent>> {
        let held = self.0.lock().expect("plate alert evidence");
        let item = held.get(&id).filter(|item| item.expires > Instant::now())?;
        Some(item.intent.clone())
    }

    fn spend(&self, id: Uuid, destination: Destination) -> Option<Authorized> {
        let mut held = self.0.lock().expect("plate alert evidence");
        let item = held
            .get_mut(&id)
            .filter(|item| item.expires > Instant::now())?;
        let slot = item
            .remaining
            .iter()
            .position(|(target, _)| *target == destination)?;
        let (_, photo) = item.remaining.swap_remove(slot);
        let jpeg = item.jpeg.clone().filter(|_| photo);
        if item.remaining.is_empty() {
            held.remove(&id);
        }
        Some(Authorized { jpeg })
    }

    pub(super) async fn authorize(
        &self,
        pool: &Pool,
        photos: &Photos,
        row: &store::Pending,
        destination: Destination,
    ) -> sqlx::Result<Option<Authorized>> {
        let Some(intent) = self.intent(row.event_id) else {
            row.cancel(pool).await?;
            return Ok(None);
        };
        if !intent.claim(pool, row).await? {
            row.cancel(pool).await?;
            return Ok(None);
        }
        let authorized = self.spend(row.event_id, destination);
        let scope = intent.scope;
        if authorized.is_none()
            || scope
                .job
                .is_some_and(|job| !photos.live_job(scope.printer, job))
        {
            row.retire(pool).await?;
            return Ok(None);
        }
        Ok(authorized)
    }
}
