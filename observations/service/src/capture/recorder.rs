//! The release keeps one serialized recorder. No sampler mutation becomes
//! visible until its database operation succeeds.

use std::{num::NonZeroU16, sync::Arc};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::identity_v1::{Caller, Identity},
    observations::{
        capture_v1::{
            Consumer, PURPOSES, Phase, PolicyError, Purpose, Revision, Sampling, Settings,
            archives::Rule,
        },
        measurements_v1::{Observation, ProducerGrant, ReadError, Series, WriteError},
    },
    storage::objects_v1::policies::Catalog,
};
use tokio::sync::broadcast;

use super::{Capture, Selection, retention};
use crate::{
    Observations,
    store::{
        Store,
        policy::{Epoch, Pending, Recovery, Saved, Window},
    },
};

/// Result of one authorized input. Only a durable receipt is replayable.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Receipt {
    /// One journal entry, shared by its selected durable purposes.
    Committed,
    /// The same immutable evidence was already committed.
    Duplicate,
    /// No durable destination. Never retry this as an unacknowledged write.
    Transient,
}

/// Saving a policy requires both an authorized edit and a current store.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CaptureError {
    #[error(transparent)]
    Policy(#[from] PolicyError),
    #[error(transparent)]
    Write(#[from] WriteError),
}

/// Installation-local policy and producer grants. Never distribute this
/// handle to an individual producer or an untrusted settings client.
pub struct Recorder {
    pub(super) catalog: Option<Arc<dyn Catalog>>,
    pub(super) capture: Capture,
    pub(super) store: Store,
    pub(super) epoch: Epoch,
    pub(super) pending: Option<Pending>,
    notices: broadcast::Sender<Series>,
}

pub(crate) enum Recovered {
    Unchanged,
    Graph(Series),
    Rebind,
}

impl Observations {
    /// Load approved settings without restoring process-local authority.
    /// Register the current bindings again before accepting new evidence.
    ///
    /// # Errors
    /// Returns `Unavailable` on missing, corrupt or divergent state.
    pub async fn recorder(
        &self,
        identity: Arc<dyn Identity>,
        buffer_limit: NonZeroU16,
    ) -> Result<Recorder, ReadError> {
        let saved = self.store.policy().await.map_err(|cause| {
            tracing::warn!(%cause, "Observations could not load capture policy");
            ReadError::Unavailable
        })?;
        let mut capture = Capture::new(identity, buffer_limit);
        let epoch = capture.restore(saved)?;
        Ok(Recorder {
            capture,
            catalog: self.catalog.clone(),
            store: self.store.clone(),
            epoch,
            pending: None,
            notices: self.notices.clone(),
        })
    }
}

impl Capture {
    fn restore(&mut self, saved: Saved) -> Result<Epoch, ReadError> {
        retention::check_limit(&saved.configuration, self.buffer_limit).map_err(|cause| {
            tracing::warn!(%cause, "saved buffer exceeds the installation limit");
            ReadError::Unavailable
        })?;
        self.streams.clear();
        self.advance();
        self.archives = saved.archives;
        self.settings.configuration = saved.configuration;
        self.applied_at = saved.applied;
        Ok(saved.epoch)
    }

    // Stage only control edits this way. Per-reading selection copies one
    // stream's bounded sampler state, not the registry or buffer contents.
    fn staged(&self) -> Self {
        Self {
            identity: self.identity.clone(),
            archives: self.archives.clone(),
            settings: self.settings.clone(),
            applied_at: self.applied_at,
            streams: self.streams.clone(),
            fallback: self.fallback.clone(),
            buffer_limit: self.buffer_limit,
        }
    }

    fn window(&self, series: Series, phase: Phase, at: DateTime<Utc>) -> Window {
        let enabled = PURPOSES
            .into_iter()
            .filter(|&purpose| {
                self.settings
                    .configuration
                    .resolve(series, phase, purpose)
                    .sampling
                    != Sampling::Off
            })
            .collect();
        Window {
            series,
            at,
            enabled,
            resume: false,
            registrations: Vec::new(),
        }
    }
}

impl Recorder {
    pub(crate) fn with_graph_fallback(mut self, fallback: crate::GraphPolicy) -> Self {
        self.capture.fallback = fallback;
        self
    }

    /// Finish an interrupted commit before advancing the live sampler.
    pub(crate) async fn recover(&mut self) -> Result<Recovered, WriteError> {
        let Some(pending) = self.pending else {
            return Ok(Recovered::Unchanged);
        };
        let binding = match pending {
            Pending::Control => None,
            // One receipt feeds all bindings on this stream. Verify the
            // registration of a consumer that admitted it, not a reader.
            Pending::Receipt(input) => self
                .capture
                .streams
                .get(&input.series)
                .and_then(|stream| {
                    stream
                        .consumers
                        .iter()
                        .find(|c| c.scope.contains(input.observed_at))
                })
                .map(|consumer| consumer.scope.into()),
        };
        let result = match self.store.recover(self.epoch, pending, binding).await? {
            Recovery::RolledBack => Recovered::Unchanged,
            Recovery::Recorded(epoch, input) => {
                let stream = self
                    .capture
                    .streams
                    .get_mut(&input.series)
                    .ok_or(WriteError::Forbidden)?;
                let selected = stream.select(input);
                self.epoch = epoch;
                let _ = self.notices.send(input.series);
                if selected.contains(&Purpose::History) {
                    Recovered::Graph(input.series)
                } else {
                    Recovered::Unchanged
                }
            }
            Recovery::Reload(saved) => {
                self.epoch = self.capture.restore(*saved).map_err(|cause| {
                    tracing::warn!(%cause, "cannot recover saved capture settings");
                    WriteError::Unavailable
                })?;
                Recovered::Rebind
            }
        };
        self.pending = None;
        Ok(result)
    }

    /// Read settings, preview and inspect this recorder's current windows.
    /// An edit must still pass authorization and compare against the store.
    #[must_use]
    pub fn policy(&self) -> &Capture {
        &self.capture
    }

    /// Persist the edit and all affected coverage boundaries together.
    ///
    /// # Errors
    /// Rejects denied, stale or invalid edits and failed or conflicting writes.
    pub async fn apply(
        &mut self,
        caller: &Caller,
        edit: Settings,
        at: DateTime<Utc>,
    ) -> Result<Revision, CaptureError> {
        let identity = self.capture.identity.clone();
        super::admin::authorize(&identity, caller).await?;
        self.apply_authorized(edit, at, super::admin::authorize(&identity, caller))
            .await
    }

    pub(crate) async fn apply_authorized(
        &mut self,
        edit: Settings,
        at: DateTime<Utc>,
        recheck: impl Future<Output = Result<(), PolicyError>> + Send,
    ) -> Result<Revision, CaptureError> {
        self.capture.validate(&edit, None)?;
        self.commit_edit(edit, None, at, recheck).await
    }

    // Both the trusted installation and Settings validate under exclusive
    // access before staging. Only Settings requires live assignment targets.
    pub(super) async fn commit_edit(
        &mut self,
        edit: Settings,
        archives: Option<Vec<Rule>>,
        at: DateTime<Utc>,
        recheck: impl Future<Output = Result<(), PolicyError>> + Send,
    ) -> Result<Revision, CaptureError> {
        let mut proposed = self.capture.staged();
        proposed.install_rules(archives, &edit.configuration, at);
        let revision = proposed.install(edit, at)?;
        let windows: Vec<_> = proposed
            .streams
            .iter()
            .map(|(&series, stream)| proposed.window(series, stream.phase, at))
            .collect();
        let edit = Some((
            &proposed.settings.configuration,
            proposed.archives.as_slice(),
            at,
        ));
        let staged = self
            .store
            .stage_control(self.epoch, edit, &windows)
            .await
            .map_err(WriteError::from)?;
        recheck.await?;
        self.epoch = staged.finish(&mut self.pending).await?;
        self.capture = proposed;
        Ok(revision)
    }

    /// Bind the exact active series and start a new window. The owner must
    /// first activate the source and verify the consumer bindings.
    ///
    /// # Errors
    /// Rejects invalid scopes, stale state and unverifiable storage.
    pub async fn register(
        &mut self,
        series: Series,
        consumers: Vec<Consumer>,
        phase: Phase,
        at: DateTime<Utc>,
    ) -> Result<ProducerGrant, WriteError> {
        let (grant, stream) = self.capture.registration(series, consumers, phase, at)?;
        let mut window = self.capture.window(series, phase, at);
        window.resume = !self.capture.streams.contains_key(&series);
        window.registrations = stream.consumers.iter().map(|c| c.scope.into()).collect();
        self.epoch = self
            .store
            .control(self.epoch, &[window], &mut self.pending)
            .await?;
        self.capture.streams.insert(series, stream);
        self.capture.advance();
        Ok(grant)
    }

    /// Apply a phase change even if the device sent no readings.
    ///
    /// # Errors
    /// Rejects stale grants, backdated transitions and failed writes.
    pub async fn transition(
        &mut self,
        grant: &ProducerGrant,
        series: Series,
        phase: Phase,
        at: DateTime<Utc>,
    ) -> Result<(), WriteError> {
        let window = self.capture.window(series, phase, at);
        let stream = self
            .capture
            .streams
            .get_mut(&series)
            .ok_or(WriteError::Forbidden)?;
        let mut proposed = stream.clone();
        proposed.transition(
            grant,
            series,
            &self.capture.settings.configuration,
            phase,
            at,
        )?;
        self.epoch = self
            .store
            .control(self.epoch, &[window], &mut self.pending)
            .await?;
        *stream = proposed;
        Ok(())
    }

    /// Close the current window before retiring its source.
    ///
    /// # Errors
    /// Refuses an unknown, stale or backdated retirement or a failed write.
    pub async fn retire(&mut self, series: Series, at: DateTime<Utc>) -> Result<(), WriteError> {
        let stream = self
            .capture
            .streams
            .get(&series)
            .ok_or(WriteError::Forbidden)?;
        if at < stream.watermark {
            return Err(WriteError::Conflict);
        }
        let window = Window {
            series,
            at,
            enabled: Selection::new(),
            resume: false,
            registrations: Vec::new(),
        };
        self.epoch = self
            .store
            .control(self.epoch, &[window], &mut self.pending)
            .await?;
        self.capture.retire(series);
        Ok(())
    }

    /// Admit one normalized input under the registered window. Retry an
    /// uncertain receipt with the original grant, ID and evidence before
    /// submitting another reading. Reload and rebind on divergent state.
    ///
    /// # Errors
    /// Refuses wrong authority, stale sources, conflicting evidence and
    /// unverified storage. A failure never advances the local sampler.
    pub async fn submit(
        &mut self,
        grant: &ProducerGrant,
        input: Observation,
    ) -> Result<Receipt, WriteError> {
        if let Some(Pending::Receipt(original)) = self.pending {
            self.capture.authorized_stream(grant, input)?;
            original.check_retry(input)?;
            if matches!(self.recover().await?, Recovered::Rebind) {
                return Err(WriteError::Conflict);
            }
        }
        self.record(grant, input).await.map(|(receipt, _)| receipt)
    }

    /// Detector and archive commits are not graph invalidations.
    pub(crate) async fn record(
        &mut self,
        grant: &ProducerGrant,
        input: Observation,
    ) -> Result<(Receipt, bool), WriteError> {
        let stream = self.capture.authorized_stream(grant, input)?;
        let mut staged = stream.clone();
        let selected = staged.decide(input);
        let (epoch, receipt) = self
            .store
            .capture(self.epoch, input, &selected, &mut self.pending)
            .await?;
        if receipt != Receipt::Duplicate {
            self.epoch = epoch;
            *stream = staged;
            stream.buffer_selected(input, &selected);
        }
        if receipt == Receipt::Committed {
            let _ = self.notices.send(input.series);
        }
        Ok((
            receipt,
            receipt == Receipt::Committed && selected.contains(&Purpose::History),
        ))
    }
}
