//! Recover through `Active` so the next poll keeps its graph invalidations
//! and a lost control acknowledgement also invalidates the old channels.

use prism3d_contracts::{
    host::identity_v1::Caller,
    observations::capture_v1::{
        Administration, Decision, Overview, PolicyError, Revision, Settings,
    },
};

use super::PrinterHistory;
use crate::capture::admin::{authorize, refusal};

impl Administration for PrinterHistory {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            let identity = self.capture.lock().await.recorder.authority();
            authorize(&identity, caller).await?;
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(refusal)?;
            active.recorder.inspect(edit).await
        })
    }

    fn save<'a>(&'a self, caller: &'a Caller, edit: Settings) -> Decision<'a, Revision> {
        Box::pin(async move {
            let identity = self.capture.lock().await.recorder.authority();
            authorize(&identity, caller).await?;
            // Arm before queuing for the sampler. A waiting producer must
            // not lose polls to a stalled final Supervisor check. Only the
            // uncommitted edit may be interrupted, never a dispatched commit.
            let waiting = self.producer_waiting.notified();
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(refusal)?;
            active
                .recorder
                .save(edit, async {
                    tokio::select! {
                        biased;
                        result = authorize(&identity, caller) => result,
                        () = waiting => Err(PolicyError::Conflict),
                    }
                })
                .await
        })
    }
}
