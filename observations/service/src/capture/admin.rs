//! Inspect the same policy and bindings that admit producer inputs. A saved
//! override can outlive registration; it must never target a replacement.

use std::{collections::HashSet, sync::Arc};

use chrono::Utc;
use prism3d_contracts::{
    host::identity_v1::{Action, Caller, Identity},
    observations::{
        capture_v1::{
            Administration, Channel, Decision, Device, Overview, PolicyError, Revision, Settings,
            archives, retention::Options,
        },
        measurements_v1::WriteError,
    },
};
use tokio::sync::{Mutex, MutexGuard};

use super::{Capture, CaptureError, Recorder, choices};
use crate::store::policy::Recovery;

/// Bind Settings to a release's shared standalone recorder. For Machines,
/// use the `Administration` port of the existing `PrinterHistory` instead.
pub fn administration(recorder: Arc<Mutex<Recorder>>) -> Arc<dyn Administration> {
    Arc::new(Direct(recorder))
}

/// Bind the archive-aware editor to the same standalone recorder.
pub fn archive_administration(recorder: Arc<Mutex<Recorder>>) -> Arc<dyn archives::Administration> {
    Arc::new(Direct(recorder))
}

struct Direct(Arc<Mutex<Recorder>>);

#[derive(Clone, Copy)]
enum Access {
    Inspect,
    Save,
}

impl Direct {
    async fn lock(&self, access: Access) -> Result<MutexGuard<'_, Recorder>, PolicyError> {
        match access {
            Access::Inspect => Ok(self.0.lock().await),
            // A direct editor may hold the recorder while waiting for the
            // same Host connection that a local HTTP save already holds.
            Access::Save => self.0.try_lock().map_err(|_busy| PolicyError::Conflict),
        }
    }

    async fn authorized(
        &self,
        caller: &Caller,
        access: Access,
    ) -> Result<MutexGuard<'_, Recorder>, PolicyError> {
        let identity = self.lock(access).await?.authority();
        authorize(&identity, caller).await?;
        let mut recorder = self.lock(access).await?;
        if !Arc::ptr_eq(&identity, &recorder.policy().identity) {
            return Err(PolicyError::Conflict);
        }
        // Only the standalone producer owner can reload and rebind. Leave
        // its grants and epoch intact so it still sees the conflict.
        if let Some(pending) = recorder.pending {
            let outcome = recorder
                .store
                .recover(recorder.epoch, pending, None)
                .await
                .map_err(WriteError::from)
                .map_err(refusal)?;
            if !matches!(outcome, Recovery::RolledBack) {
                return Err(PolicyError::Unavailable);
            }
            recorder.pending = None;
        }
        Ok(recorder)
    }
}

impl Administration for Direct {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            self.authorized(caller, Access::Inspect)
                .await?
                .inspect(edit, None)
                .await
        })
    }

    fn save<'a>(&'a self, caller: &'a Caller, edit: Settings) -> Decision<'a, Revision> {
        Box::pin(async move {
            let mut recorder = self.authorized(caller, Access::Save).await?;
            let identity = recorder.authority();
            recorder
                .save(edit, None, Utc::now(), authorize(&identity, caller))
                .await
        })
    }
}

impl archives::Administration for Direct {
    fn review<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a archives::Edit>,
    ) -> archives::Decision<'a, archives::Overview> {
        Box::pin(async move {
            let (view, catalog) = {
                let recorder = self.authorized(caller, Access::Inspect).await?;
                (recorder.review(edit).await?, recorder.catalog.clone())
            };
            choices::overview(view, catalog.as_deref(), edit).await
        })
    }

    fn replace<'a>(
        &'a self,
        caller: &'a Caller,
        edit: archives::Edit,
    ) -> archives::Decision<'a, Revision> {
        Box::pin(async move {
            // A destination probe must not block the standalone producer.
            // A recorder swap invalidates the original edit revision.
            let catalog = self.authorized(caller, Access::Save).await?.catalog.clone();
            let _approval = choices::hold(catalog.as_deref(), &edit).await?;
            let mut recorder = self.lock(Access::Save).await?;
            let identity = recorder.authority();
            Ok(recorder
                .save(
                    edit.settings,
                    edit.archives,
                    Utc::now(),
                    authorize(&identity, caller),
                )
                .await?)
        })
    }
}

pub(crate) async fn authorize(
    identity: &Arc<dyn Identity>,
    caller: &Caller,
) -> Result<(), PolicyError> {
    identity.authorize(caller, Action::Administer).await?;
    Ok(())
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
    // Every edit installs a boundary for every registered series, so even
    // an unchanged schedule needs exclusive access before staging.
    pub(super) fn staged(&mut self) -> Result<Self, PolicyError> {
        self.check_write().or(Err(PolicyError::Conflict))?;
        Ok(Self {
            identity: self.identity.clone(),
            archives: self.archives.clone(),
            settings: self.settings.clone(),
            applied_at: self.applied_at,
            streams: self.streams.clone(),
            fallback: self.fallback.clone(),
            buffer_limit: self.buffer_limit,
        })
    }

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
        self.check_targets(proposed, &devices)
    }
}

impl Recorder {
    fn authority(&self) -> Arc<dyn Identity> {
        self.policy().identity.clone()
    }

    pub(crate) async fn review(
        &self,
        edit: Option<&archives::Edit>,
    ) -> Result<archives::Overview, PolicyError> {
        let capture = self
            .inspect(
                edit.map(|e| &e.settings),
                edit.and_then(|e| e.archives.as_deref()),
            )
            .await?;
        Ok(archives::Overview {
            capture,
            archives: self
                .capture
                .archives
                .iter()
                .map(|s| s.rule.clone())
                .collect(),
            policies: None,
        })
    }

    pub(crate) async fn inspect(
        &self,
        edit: Option<&Settings>,
        archives: Option<&[archives::Rule]>,
    ) -> Result<Overview, PolicyError> {
        let capture = self.policy();
        let impacts = if let Some(edit) = edit {
            let impacts = capture.preview_edit(edit, archives)?;
            capture.targets(edit)?;
            impacts
        } else {
            Vec::new()
        };
        self.verify_policy().await?;
        let channels = capture
            .streams
            .iter()
            .map(|(&series, stream)| Channel {
                series,
                retention: capture.bounds(&capture.settings.configuration, series),
                phase: stream.phase,
                bindings: stream.consumers.iter().map(|c| c.scope).collect(),
                rules: stream.rules.clone(),
            })
            .collect();
        Ok(Overview {
            retention_options: Options::new(capture.buffer_limit),
            settings: capture.snapshot(),
            channels,
            impacts,
        })
    }

    // Never trust the sampler after losing its journal or another recorder
    // advancing the epoch, even if the resulting schedules look identical.
    pub(super) async fn verify_policy(&self) -> Result<(), PolicyError> {
        let saved = self.store.policy().await.map_err(|cause| {
            tracing::warn!(%cause, "could not verify capture settings");
            PolicyError::Unavailable
        })?;
        if saved.epoch != self.epoch
            || saved.configuration != self.capture.settings.configuration
            || saved.archives != self.capture.archives
        {
            return Err(PolicyError::Unavailable);
        }
        Ok(())
    }

    pub(crate) async fn save(
        &mut self,
        edit: Settings,
        archives: Option<Vec<archives::Rule>>,
        at: chrono::DateTime<Utc>,
        recheck: impl Future<Output = Result<(), PolicyError>> + Send,
    ) -> Result<Revision, PolicyError> {
        self.policy().validate(&edit, archives.as_deref())?;
        self.policy().targets(&edit)?;
        self.commit_edit(edit, archives, at, recheck)
            .await
            .map_err(|error| match error {
                CaptureError::Policy(error) => error,
                CaptureError::Write(error) => refusal(error),
            })
    }

    /// Commit a combined installation edit at the trusted producer boundary.
    ///
    /// # Errors
    /// Refuse lost authority, invalid choices or unverified Storage approvals.
    pub async fn apply_archives(
        &mut self,
        caller: &Caller,
        edit: archives::Edit,
        at: chrono::DateTime<Utc>,
    ) -> Result<Revision, archives::Error> {
        let identity = self.authority();
        authorize(&identity, caller).await?;
        let _approval = choices::hold(self.catalog.as_deref(), &edit).await?;
        Ok(self
            .save(
                edit.settings,
                edit.archives,
                at,
                authorize(&identity, caller),
            )
            .await?)
    }
}
