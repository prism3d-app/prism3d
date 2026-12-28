//! Read from the installation's existing recorder. Never create a second
//! sampler, register a consumer or change the detector schedule here.

use std::{num::NonZeroU32, sync::Arc};

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    capture_v1::{
        Requirement, RuleInput,
        recovery::{Access, Detector, Error, Recovery, Window},
    },
    measurements_v1::{
        AsOf, BindingScope, Cursor, HistoryAccess, HistoryGrant, ReadError, ReadPurpose,
        ReplayError, ReplayPage, ReplayReader,
    },
};
use tokio::sync::Mutex;

use super::Recorder;
use crate::{MAX_ROWS, Reply, store::Store};

/// Bind a domain verifier to the single shared standalone recorder.
/// Keep the returned reader through settlement. Source or recorder replacement
/// must use the same release exclusion as binding edits.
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
    registered_at: DateTime<Utc>,
    _window: Arc<Window>,
    store: Store,
    access: Arc<HistoryAccess>,
}

impl Recovery for Registered {
    fn hold<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        requirement: Requirement,
        _access: Access,
    ) -> Reply<'a, Detector, Error> {
        Box::pin(async move {
            let scope = self
                .access
                .authorize(grant, ReadPurpose::Recovery)
                .map_err(ReplayError::from)?;
            // Neither caller queues under Host and binding fences behind
            // a producer or a Settings recheck. Pin just this registration.
            let (policy, window, registered_at, store) = {
                let recorder = self
                    .recorder
                    .try_lock()
                    .map_err(|_busy| ReplayError::Read(ReadError::Unavailable))?;
                let (policy, window, start) = recorder.detector(scope, requirement).await?;
                (policy, window, start, recorder.store.clone())
            };
            let tail = store.detector_tail(scope).await?;
            Ok(Detector {
                window: *window,
                policy,
                tail,
                reader: Arc::new(Held {
                    scope,
                    registered_at,
                    _window: window,
                    store,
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
    ) -> Result<(RuleInput, Arc<Window>, DateTime<Utc>), Error> {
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
        Ok((*policy, stream.window.clone(), stream.registered_at))
    }
}

impl Held {
    fn authorize(&self, grant: &HistoryGrant) -> Result<BindingScope, ReplayError> {
        let scope = self.access.authorize(grant, ReadPurpose::Recovery)?;
        if scope != self.scope {
            return Err(ReplayError::WrongScope);
        }
        Ok(scope)
    }
}

impl ReplayReader for Held {
    fn as_of<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        checkpoint: Cursor,
        at: DateTime<Utc>,
    ) -> Reply<'a, AsOf, ReplayError> {
        Box::pin(async move {
            let scope = self.authorize(grant)?;
            let point = self.store.as_of(scope, checkpoint, at).await?;
            // A previous registration may have sampled more coarsely. Its
            // last retained value cannot prove no later input was skipped.
            if point
                .latest
                .is_some_and(|sample| sample.observed_at < self.registered_at)
            {
                return Err(ReplayError::Gap);
            }
            Ok(point)
        })
    }

    fn catch_up<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        after: Option<Cursor>,
        limit: NonZeroU32,
    ) -> Reply<'a, ReplayPage, ReplayError> {
        Box::pin(async move {
            let scope = self.authorize(grant)?;
            self.store.replay(scope, after, limit.min(MAX_ROWS)).await
        })
    }
}
