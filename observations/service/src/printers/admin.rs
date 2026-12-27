//! Recover through `Active` so the next poll keeps its graph invalidations
//! and a lost control acknowledgement also invalidates the old channels.

use std::sync::atomic::{AtomicUsize, Ordering};

use prism3d_contracts::{
    host::identity_v1::Caller,
    observations::capture_v1::{
        Administration, Decision, Overview, PolicyError, Revision, Settings, archives,
    },
};
use tokio::sync::{MutexGuard, Notify};

use super::{Active, PrinterHistory};
use crate::capture::admin::{authorize, refusal};
use crate::capture::choices;

#[derive(Default)]
pub(super) struct Producers {
    queued: AtomicUsize,
    arrived: Notify,
}

struct Waiting<'a>(&'a Producers);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.queued.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Producers {
    async fn interrupt(&self) {
        // Arm first: a producer either already counts or wakes this future.
        let arrival = self.arrived.notified();
        if self.queued.load(Ordering::SeqCst) == 0 {
            arrival.await;
        }
    }
}

impl PrinterHistory {
    pub(super) async fn recheck(&self, caller: &Caller) -> Result<(), PolicyError> {
        tokio::select! {
            biased;
            result = authorize(&self.identity, caller) => result,
            () = self.producers.interrupt() => Err(PolicyError::Conflict),
        }
    }

    pub(super) async fn producer(&self) -> MutexGuard<'_, Active> {
        self.producers.queued.fetch_add(1, Ordering::SeqCst);
        let _waiting = Waiting(&self.producers);
        self.producers.arrived.notify_waiters();
        self.capture.lock().await
    }
}

impl Administration for PrinterHistory {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            authorize(&self.identity, caller).await?;
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(refusal)?;
            active.recorder.inspect(edit, None).await
        })
    }

    fn save<'a>(&'a self, caller: &'a Caller, edit: Settings) -> Decision<'a, Revision> {
        Box::pin(async move {
            authorize(&self.identity, caller).await?;
            self.commit(caller, edit, None).await
        })
    }
}

impl PrinterHistory {
    async fn commit(
        &self,
        caller: &Caller,
        edit: Settings,
        rules: Option<Vec<archives::Rule>>,
    ) -> Result<Revision, PolicyError> {
        // Never wait with a local grant held: an installation edit can
        // already own the sampler and need Host for its final check.
        let mut active = self
            .capture
            .try_lock()
            .map_err(|_busy| PolicyError::Conflict)?;
        active.recover().await.map_err(refusal)?;
        active
            .recorder
            .save(edit, rules, chrono::Utc::now(), self.recheck(caller))
            .await
    }
}

impl archives::Administration for PrinterHistory {
    fn review<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a archives::Edit>,
    ) -> archives::Decision<'a, archives::Overview> {
        Box::pin(async move {
            authorize(&self.identity, caller).await?;
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(refusal)?;
            let view = active.recorder.review(edit).await?;
            drop(active);
            choices::overview(view, self.owner.catalog.as_deref(), edit).await
        })
    }

    fn replace<'a>(
        &'a self,
        caller: &'a Caller,
        edit: archives::Edit,
    ) -> archives::Decision<'a, Revision> {
        Box::pin(async move {
            authorize(&self.identity, caller).await?;
            let _approval = choices::hold(self.owner.catalog.as_deref(), &edit).await?;
            Ok(self.commit(caller, edit.settings, edit.archives).await?)
        })
    }
}
