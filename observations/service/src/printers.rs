//! Installation-side adapter for dedicated printer sensors. The release
//! retains the concrete handle and gives Machines only `PrinterGraphs`.

mod admin;
mod prints;
pub use prints::{LivePrint, PrintStart};

use std::{
    collections::{HashMap, HashSet},
    num::{NonZeroU16, NonZeroU32},
    sync::Arc,
};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    host::identity_v1::{Caller, Identity},
    observations::{
        capture_v1::{Consumer, Phase, PolicyError, Revision, Settings},
        measurements_v1::{
            BindingScope, Capability, HistoryAccess, HistoryGrant, Observation, ProducerGrant,
            ReadError, Resource, Series, TimeRange, WriteError,
        },
        printer_v1::{Graph, Input, PrinterGraphs, Reply, series},
    },
};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    GraphExpiry, GraphPolicy, Observations, PrinterRelease, TieredReader,
    capture::{CaptureError, Recorder, Recovered, admin::authorize},
};

/// One recorder for the installation, serialized with policy edits and
/// retirement. Reads use separate owner snapshots, never the sampler lock.
pub struct PrinterHistory {
    owner: Arc<Observations>,
    capture: Mutex<Active>,
    // Initial Host admission must not hold the sampler.
    identity: Arc<dyn Identity>,
    producers: admin::Producers,
    reader: TieredReader,
    policy: GraphPolicy,
    overrides: HashMap<Series, GraphPolicy>,
}

struct Active {
    recorder: Recorder,
    channels: HashMap<Series, Channel>,
    expired: HashMap<Series, DateTime<Utc>>,
    invalidated: HashSet<Series>,
}

impl Active {
    async fn recover(&mut self) -> Result<(), WriteError> {
        match self.recorder.recover().await? {
            Recovered::Unchanged => (),
            Recovered::Graph(series) => {
                self.invalidated.insert(series);
            }
            Recovered::Rebind => self.channels.clear(),
        }
        Ok(())
    }
}

struct Channel {
    grant: ProducerGrant,
    scope: BindingScope,
    phase: Phase,
}

impl Observations {
    /// Bind a trusted Machines issuer to a fresh process-local sampler.
    /// Reopen the saved policy, never install an implicit recording default.
    ///
    /// # Errors
    /// Refuse unavailable, corrupt or mismatched owner state.
    pub async fn printer_history(
        self: &Arc<Self>,
        access: HistoryAccess,
        identity: Arc<dyn Identity>,
        buffer_limit: NonZeroU16,
        policy: GraphPolicy,
    ) -> Result<Arc<PrinterHistory>, ReadError> {
        let recorder = self.recorder(identity.clone(), buffer_limit).await?;
        Ok(Arc::new(PrinterHistory {
            owner: self.clone(),
            identity,
            producers: admin::Producers::default(),
            reader: self.tiered_reader(access),
            policy,
            overrides: HashMap::new(),
            capture: Mutex::new(Active {
                recorder,
                channels: HashMap::new(),
                expired: HashMap::new(),
                invalidated: HashSet::new(),
            }),
        }))
    }
}

fn dedicated(scope: BindingScope) -> Result<Series, WriteError> {
    let Resource::Machine(machine) = scope.resource else {
        return Err(WriteError::Forbidden);
    };
    let s = scope.series;
    if scope.until.is_some()
        || !matches!(s.capability, Capability::Temperature | Capability::FanSpeed)
        || s != series(machine, scope.revision, s.capability, s.channel)
    {
        return Err(WriteError::Forbidden);
    }
    Ok(s)
}

fn generation_error(error: ReadError) -> WriteError {
    tracing::warn!(%error, "cannot verify the printer source generation");
    WriteError::Unavailable
}

impl PrinterHistory {
    /// Supply trusted per-series age policies at composition, before sharing
    /// this handle. An override never reopens an expired boundary.
    pub fn set_policy(&mut self, series: Series, policy: GraphPolicy) {
        self.overrides.insert(series, policy);
    }

    fn policy(&self, series: Series) -> &GraphPolicy {
        self.overrides.get(&series).unwrap_or(&self.policy)
    }

    /// Read current settings through the registered Host authority.
    ///
    /// # Errors
    /// Refuse a caller without current administration rights.
    pub async fn settings(&self, caller: &Caller) -> Result<Settings, PolicyError> {
        authorize(&self.identity, caller).await?;
        let mut active = self.capture.lock().await;
        active.recover().await.map_err(|error| {
            tracing::warn!(%error, "printer capture settings could not be verified");
            PolicyError::Conflict
        })?;
        let snapshot = active.recorder.policy().snapshot();
        drop(active);
        authorize(&self.identity, caller).await?;
        Ok(snapshot)
    }

    /// Commit an approved capture edit between inputs.
    ///
    /// # Errors
    /// Reject denied or stale edits and unverified owner state.
    pub async fn apply(
        &self,
        caller: &Caller,
        edit: Settings,
        at: DateTime<Utc>,
    ) -> Result<Revision, CaptureError> {
        authorize(&self.identity, caller).await?;
        let mut active = self.capture.lock().await;
        active.recover().await?;
        active
            .recorder
            .apply_authorized(edit, at, self.recheck(caller))
            .await
    }

    async fn start(
        &self,
        active: &mut Active,
        input: Input,
        phase: Phase,
    ) -> Result<(), WriteError> {
        let scope = input.scope;
        let s = scope.series;
        let previous = self
            .owner
            .active_generation(s.source)
            .await
            .map_err(generation_error)?;
        if previous != Some(s.generation) {
            // An edit retires all live channels first. Never let an input
            // for a different revision displace a running producer.
            if active.channels.keys().any(|old| old.source == s.source) {
                return Err(WriteError::StaleSource);
            }
            self.owner
                .activate(s.source, previous, s.generation)
                .await?;
        }
        let consumer = Consumer {
            scope,
            requirements: Vec::new(),
        };
        let grant = active
            .recorder
            .register(s, vec![consumer], phase, input.at)
            .await?;
        active.channels.insert(
            s,
            Channel {
                grant,
                scope,
                phase,
            },
        );
        Ok(())
    }

    async fn accept(&self, input: Input) -> Result<bool, WriteError> {
        let s = dedicated(input.scope)?;
        if !input.scope.contains(input.at) {
            return Err(WriteError::Forbidden);
        }
        let mut active = self.producer().await;
        active.recover().await?;
        let changed = self.submit(&mut active, input).await?;
        // Consume a pending notification only when the caller can receive it.
        Ok(active.invalidated.remove(&s) || changed)
    }

    async fn submit(&self, active: &mut Active, input: Input) -> Result<bool, WriteError> {
        let s = input.scope.series;
        if !active.channels.contains_key(&s) {
            // On a cold start silence cannot establish an idle/printing
            // policy. Still expire the known graph while the device is down.
            let Some(phase) = input.phase else {
                return self
                    .expire(&mut active.expired, input.scope, input.at)
                    .await;
            };
            self.start(active, input, phase).await?;
        }
        let Active {
            channels,
            recorder,
            expired,
            invalidated,
        } = active;
        let channel = channels.get_mut(&s).ok_or(WriteError::Forbidden)?;
        if input.scope != channel.scope {
            return Err(WriteError::Forbidden);
        }
        if let Some(phase) = input.phase
            && phase != channel.phase
        {
            recorder
                .transition(&channel.grant, s, phase, input.at)
                .await?;
            channel.phase = phase;
        }
        let changed = self.expire(expired, channel.scope, input.at).await?;
        if changed {
            // Expiry committed independently. A failed or cancelled append
            // must not eat the notice for the rest of the expiry interval.
            invalidated.insert(s);
        }
        let Some(reading) = input.reading else {
            return Ok(false);
        };
        let observation = Observation {
            series: s,
            observed_at: input.at,
            id: input.id,
            reading,
        };
        let (_, graphed) = recorder.record(&channel.grant, observation).await?;
        Ok(graphed)
    }

    async fn expire(
        &self,
        expired: &mut HashMap<Series, DateTime<Utc>>,
        scope: BindingScope,
        at: DateTime<Utc>,
    ) -> Result<bool, WriteError> {
        // Keep expiry work off the two-second poll path. Shorter policies
        // still get at least one pass per retention interval.
        const CADENCE: TimeDelta = TimeDelta::minutes(1);
        let policy = self.policy(scope.series);
        let Some(keep) = policy.retention() else {
            return Ok(false);
        };
        if at - scope.from < keep
            || expired
                .get(&scope.series)
                .is_some_and(|last| at - *last < keep.min(CADENCE))
        {
            return Ok(false);
        }
        let advanced = self.owner.tick_expiry(scope.into(), policy, at).await?;
        expired.insert(scope.series, at);
        Ok(advanced)
    }

    async fn close(&self, scope: BindingScope, at: DateTime<Utc>) -> Result<(), WriteError> {
        let s = dedicated(scope)?;
        let mut active = self.producer().await;
        active.recover().await?;
        let old: Vec<_> = active
            .channels
            .keys()
            .copied()
            .filter(|other| other.source == s.source && other.generation == s.generation)
            .collect();
        for series in old {
            active.recorder.retire(series, at).await?;
            active.channels.remove(&series);
        }
        let binding = scope.into();
        self.owner.expire_graph(binding, GraphExpiry::Clear).await?;
        active.expired.remove(&s);
        active.invalidated.remove(&s);
        let current = self
            .owner
            .active_generation(s.source)
            .await
            .map_err(generation_error)?;
        if current == Some(s.generation) {
            // Reserve the retired generation permanently. The new generation
            // has no grants, even if there is no replacement printer.
            self.owner
                .activate(s.source, current, Uuid::new_v4().into())
                .await?;
        }
        drop(active);
        if current.is_some() {
            let release = PrinterRelease {
                series: s,
                before: at,
                all_consumers: &[binding],
            };
            while self.owner.reclaim_printer(release).await? != 0 {}
        }
        Ok(())
    }
}

impl PrinterGraphs for PrinterHistory {
    fn observe(&self, input: Input) -> Reply<'_, bool, WriteError> {
        Box::pin(self.accept(input))
    }

    fn retire(&self, scope: BindingScope, at: DateTime<Utc>) -> Reply<'_, (), WriteError> {
        Box::pin(self.close(scope, at))
    }

    fn graph<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        range: TimeRange,
        budget: NonZeroU32,
    ) -> Reply<'a, Graph, ReadError> {
        Box::pin(async move {
            let scope = self.reader.scope(grant, range)?;
            let answer = self
                .reader
                .at(self.policy(scope.series), range.end())
                .range(grant, range, budget)
                .await?;
            Ok(Graph {
                slice: answer.slice,
                resolution: answer.resolution,
                latest: answer.latest,
                last_value: answer.last_value,
            })
        })
    }
}
