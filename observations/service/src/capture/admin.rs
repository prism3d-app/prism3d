//! Inspect the same policy and bindings that admit producer inputs. A saved
//! override can outlive registration; it must never target a replacement.

use std::{collections::HashSet, sync::Arc};

use chrono::Utc;
use prism3d_contracts::{
    host::identity_v1::Caller,
    observations::{
        capture_v1::{
            Administration, Channel, Decision, Device, Overview, PolicyError, Revision, Settings,
        },
        measurements_v1::WriteError,
    },
};
use tokio::sync::Mutex;

use super::{Capture, CaptureError, Recorder};

/// Bind Settings to a release's shared standalone recorder. For Machines,
/// use the `Administration` port of the existing `PrinterHistory` instead.
pub fn administration(recorder: Arc<Mutex<Recorder>>) -> Arc<dyn Administration> {
    Arc::new(Direct(recorder))
}

struct Direct(Arc<Mutex<Recorder>>);

impl Administration for Direct {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            let mut recorder = self.0.lock().await;
            recorder.recover().await.map_err(refusal)?;
            recorder.inspect(caller, edit).await
        })
    }

    fn save<'a>(&'a self, caller: &'a Caller, edit: Settings) -> Decision<'a, Revision> {
        Box::pin(async move {
            let mut recorder = self.0.lock().await;
            recorder.recover().await.map_err(refusal)?;
            recorder.save(caller, edit).await
        })
    }
}

pub(crate) fn refusal(error: WriteError) -> PolicyError {
    match error {
        WriteError::Conflict | WriteError::StaleSource => PolicyError::Conflict,
        WriteError::Forbidden | WriteError::Unavailable | WriteError::IdentityUnverifiable => {
            PolicyError::Unavailable
        }
    }
}

impl Capture {
    fn targets(&self, edit: &Settings) -> Result<(), PolicyError> {
        let current = &self.settings.configuration;
        let proposed = &edit.configuration;
        let devices: HashSet<_> = self.streams.keys().copied().map(Device::from).collect();
        // A full-document round trip may retain or remove dormant entries
        // after restart. Only the live registry can authorize new targets.
        if proposed
            .assignments
            .iter()
            .any(|(key, id)| !devices.contains(key) && current.assignments.get(key) != Some(id))
            || proposed.devices.iter().any(|(key, schedule)| {
                !devices.contains(key) && current.devices.get(key) != Some(schedule)
            })
            || proposed.series.iter().any(|(key, schedule)| {
                !self.streams.contains_key(key) && current.series.get(key) != Some(schedule)
            })
        {
            return Err(PolicyError::UnknownTarget);
        }
        Ok(())
    }
}

impl Recorder {
    pub(crate) async fn inspect(
        &self,
        caller: &Caller,
        edit: Option<&Settings>,
    ) -> Result<Overview, PolicyError> {
        let capture = self.policy();
        let (settings, impacts) = if let Some(edit) = edit {
            let impacts = capture.preview(caller, edit).await?;
            capture.targets(edit)?;
            (capture.settings.clone(), impacts)
        } else {
            (capture.settings(caller).await?, Vec::new())
        };
        // Don't serve an old in-memory configuration as editable when this
        // owner has lost the journal or another recorder advanced its fence.
        let saved = self.store.policy().await.map_err(|cause| {
            tracing::warn!(%cause, "could not verify capture settings");
            PolicyError::Unavailable
        })?;
        if saved.epoch != self.epoch || saved.configuration != settings.configuration {
            return Err(PolicyError::Unavailable);
        }
        let channels = capture
            .streams
            .iter()
            .map(|(&series, stream)| Channel {
                series,
                phase: stream.phase,
                bindings: stream.consumers.iter().map(|c| c.scope).collect(),
                rules: stream.rules.clone(),
            })
            .collect();
        Ok(Overview {
            settings,
            channels,
            impacts,
        })
    }

    pub(crate) async fn save(
        &mut self,
        caller: &Caller,
        edit: Settings,
    ) -> Result<Revision, PolicyError> {
        self.policy().validate(caller, &edit).await?;
        self.policy().targets(&edit)?;
        self.commit_edit(edit, Utc::now())
            .await
            .map_err(|error| match error {
                CaptureError::Policy(error) => error,
                CaptureError::Write(error) => refusal(error),
            })
    }
}
