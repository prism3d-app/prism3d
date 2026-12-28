//! Read from the installation's existing recorder. Never create a second
//! sampler, register a consumer or change the detector schedule here.

use std::{num::NonZeroU32, sync::Arc};

use prism3d_contracts::observations::{
    capture_v1::{
        Requirement, RuleInput,
        recovery::{Access, Detector, Error, Recovery, Window},
    },
    measurements_v1::{
        BindingScope, Cursor, HistoryAccess, HistoryGrant, ReadError, ReadPurpose, ReplayError,
        ReplayPage, ReplayReader,
    },
};
use tokio::sync::{Mutex, OwnedMutexGuard};

use super::Recorder;
use crate::{MAX_ROWS, Reply};

/// Bind a domain verifier to the single shared standalone recorder.
/// Source replacement must use the same release exclusion as binding edits.
#[must_use]
pub fn recovery(recorder: Arc<Mutex<Recorder>>, access: HistoryAccess) -> Arc<dyn Recovery> {
    Arc::new(Registered {
        recorder,
        access: Arc::new(access),
    })
}

struct Registered {
    recorder: Arc<Mutex<Recorder>>,
    access: Arc<HistoryAccess>,
}

struct Held {
    scope: BindingScope,
    recorder: OwnedMutexGuard<Recorder>,
    access: Arc<HistoryAccess>,
}

impl Recovery for Registered {
    fn hold<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        requirement: Requirement,
        access: Access,
    ) -> Reply<'a, Detector, Error> {
        Box::pin(async move {
            let scope = self
                .access
                .authorize(grant, ReadPurpose::Recovery)
                .map_err(ReplayError::from)?;
            // An interactive Host writer can be waiting on a Settings edit
            // that holds the recorder and needs Host for its final recheck.
            let recorder = match access {
                Access::Interactive => self
                    .recorder
                    .clone()
                    .try_lock_owned()
                    .map_err(|_busy| ReplayError::Read(ReadError::Unavailable))?,
                Access::Background => self.recorder.clone().lock_owned().await,
            };
            let (policy, window) = recorder.detector(scope, requirement).await?;
            let tail = recorder.store.detector_tail(scope).await?;
            Ok(Detector {
                window,
                policy,
                tail,
                reader: Arc::new(Held {
                    scope,
                    recorder,
                    access: self.access.clone(),
                }),
            })
        })
    }
}

impl Recorder {
    async fn detector(
        &self,
        scope: BindingScope,
        requirement: Requirement,
    ) -> Result<(RuleInput, Window), Error> {
        if self.pending.is_some() {
            return Err(ReplayError::Read(ReadError::Unavailable).into());
        }
        self.verify_policy().await.map_err(|cause| {
            tracing::warn!(%cause, "cannot verify detector capture");
            ReplayError::Read(ReadError::Unavailable)
        })?;
        let series = scope.series;
        let active = self
            .store
            .active_generation(series.source)
            .await
            .map_err(ReplayError::from)?;
        let stream = self
            .capture
            .streams
            .get(&series)
            .ok_or(ReplayError::Read(ReadError::Absent))?;
        let mut matches = stream
            .rules
            .iter()
            .filter(|rule| rule.binding == scope && rule.requirement.rule == requirement.rule);
        let policy = matches.next().ok_or(ReplayError::Read(ReadError::Absent))?;
        if active != Some(series.generation) || matches.next().is_some() {
            return Err(ReplayError::Read(ReadError::Absent).into());
        }
        policy.every_reading(scope, requirement)?;
        Ok((*policy, stream.window))
    }
}

impl ReplayReader for Held {
    fn catch_up<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        after: Option<Cursor>,
        limit: NonZeroU32,
    ) -> Reply<'a, ReplayPage, ReplayError> {
        Box::pin(async move {
            let scope = self.access.authorize(grant, ReadPurpose::Recovery)?;
            if scope != self.scope {
                return Err(ReplayError::WrongScope);
            }
            self.recorder
                .store
                .replay(scope, after, limit.min(MAX_ROWS))
                .await
        })
    }
}
