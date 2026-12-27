//! Recover through `Active` so the next poll keeps its graph invalidations
//! and a lost control acknowledgement also invalidates the old channels.

use prism3d_contracts::{
    host::identity_v1::Caller,
    observations::capture_v1::{Administration, Decision, Overview, Revision, Settings},
};

use super::PrinterHistory;
use crate::capture::admin::refusal;

impl Administration for PrinterHistory {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(refusal)?;
            active.recorder.inspect(caller, edit).await
        })
    }

    fn save<'a>(&'a self, caller: &'a Caller, edit: Settings) -> Decision<'a, Revision> {
        Box::pin(async move {
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(refusal)?;
            active.recorder.save(caller, edit).await
        })
    }
}
