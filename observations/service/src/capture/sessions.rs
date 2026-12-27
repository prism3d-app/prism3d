//! Freeze volatile evidence at the event, but do not attach it to a session
//! until its domain owner confirms both identity and recording eligibility.

mod frames;

use std::{collections::HashSet, num::NonZeroU32, sync::Arc};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    observations::{
        capture_v1::Purpose,
        measurements_v1::{BindingScope, Observation, ProducerAccess, TimeRange},
    },
    storage::objects_v1::LocationId,
};
use uuid::Uuid;

use super::{Recorder, Stream};
use crate::archive::{
    ArchiveError, Attempt, Chunk, Gap, GapReason, MAX_SPAN, Outcome, Plan, Session,
};

// Bound one selection independently of Storage capacity. The measured
// long-print fixture uses 431,048 rows. This is not a recording default.
const MAX_INPUTS: u32 = 524_288;
const MAX_CHANNELS: usize = 64;

/// Release-resolved settings for this attempt, frozen independently of
/// live capture edits and Machines' print recording threshold.
#[derive(Clone, Debug)]
pub struct ArchivePolicy {
    pub location: LocationId,
    pub outcomes: HashSet<Outcome>,
    pub pre_event: Option<TimeDelta>,
    pub max_records: NonZeroU32,
}

/// Process-local evidence, not a durable session, grant or Storage reference.
pub struct Provisional {
    id: Uuid,
    attempt: Attempt,
    start: DateTime<Utc>,
    prefix: Option<TimeRange>,
    policy: ArchivePolicy,
    channels: Vec<Channel>,
}

struct Channel {
    scope: BindingScope,
    registration: Arc<ProducerAccess>,
    before: Vec<Observation>,
    loss: Option<GapReason>,
}

/// A complete selection decision, possibly with explicit coverage gaps.
/// Retain the exact compressed chunks through verification and retries.
pub struct Sealed {
    plan: Plan,
    chunks: Vec<Chunk>,
}

impl Sealed {
    /// Immutable expectations for `Archives::prepare`.
    #[must_use]
    pub fn plan(&self) -> &Plan {
        &self.plan
    }

    /// Exact bytes for `Archives::stage`, in plan order.
    #[must_use]
    pub fn chunks(&self) -> &[Chunk] {
        &self.chunks
    }

    /// Move the selection to an owner worker without copying its bytes.
    #[must_use]
    pub fn into_parts(self) -> (Plan, Vec<Chunk>) {
        (self.plan, self.chunks)
    }
}

impl Recorder {
    /// Freeze the requested portion of the pre-event ring before warm-up.
    /// Pass only verified bindings and a stable owner attempt identity.
    ///
    /// # Errors
    /// Rejects duplicate channels, unregistered or out-of-scope bindings,
    /// unresolved writes and unbounded selections.
    pub fn provision(
        &self,
        id: Uuid,
        attempt: Attempt,
        start: DateTime<Utc>,
        scopes: &[BindingScope],
        policy: ArchivePolicy,
    ) -> Result<Provisional, ArchiveError> {
        if self.pending.is_some()
            || id.is_nil()
            || !(1..=MAX_CHANNELS).contains(&scopes.len())
            || policy.max_records.get() > MAX_INPUTS
        {
            return Err(ArchiveError::Invalid);
        }
        let prefix = prefix(start, policy.pre_event)?;
        let mut seen = HashSet::new();
        let mut channels = Vec::with_capacity(scopes.len());
        let mut remaining = usize::try_from(policy.max_records.get())?;
        for &scope in scopes {
            if scope.resource != attempt.resource() || !seen.insert(scope.series) {
                return Err(ArchiveError::Invalid);
            }
            let stream = self.registered(scope, start)?;
            let channel = Channel::freeze(stream, scope, prefix, remaining)?;
            remaining -= channel.before.len();
            channels.push(channel);
        }
        Ok(Provisional {
            id,
            attempt,
            start,
            prefix,
            policy,
            channels,
        })
    }

    fn registered(&self, scope: BindingScope, at: DateTime<Utc>) -> Result<&Stream, ArchiveError> {
        self.capture
            .streams
            .get(&scope.series)
            .filter(|s| scope.contains(at) && s.consumers.iter().any(|c| c.scope == scope))
            .ok_or(ArchiveError::Conflict)
    }

    /// Close a half-open attempt interval after all its inputs have settled.
    /// `None` from the owner means the attempt never qualified. An ineligible
    /// outcome or no selected archive readings also produces no archive.
    ///
    /// # Errors
    /// Rejects a different owner record, rebinding, stale recorder, invalid
    /// interval or failed selection. No Storage write happens here.
    pub async fn seal(
        &self,
        provisional: &Provisional,
        confirmed: Option<Session>,
        outcome: Outcome,
        end: DateTime<Utc>,
    ) -> Result<Option<Sealed>, ArchiveError> {
        let Some(session) = confirmed else {
            return Ok(None);
        };
        if session.attempt() != provisional.attempt || self.pending.is_some() {
            return Err(ArchiveError::Conflict);
        }
        if !provisional.policy.outcomes.contains(&outcome) {
            return Ok(None);
        }
        let range = TimeRange::new(provisional.start, end).ok_or(ArchiveError::Invalid)?;
        let mut gaps = Vec::new();
        let mut scopes = Vec::new();
        let mut remaining = usize::try_from(provisional.policy.max_records.get())?;
        for channel in &provisional.channels {
            let stream = self.registered(channel.scope, provisional.start)?;
            channel.check(stream, range, provisional.prefix, &mut gaps)?;
            scopes.push(channel.scope);
            remaining -= channel.before.len();
        }
        let evidence = self
            .store
            .archive_inputs(self.epoch, &scopes, range, provisional.prefix, remaining)
            .await?;
        if evidence.rows.iter().all(Vec::is_empty) {
            return Ok(None);
        }
        gaps.extend(evidence.gaps);
        let mut inputs = Vec::new();
        for (channel, rows) in provisional.channels.iter().zip(evidence.rows) {
            // A different channel's active recording cannot promote this
            // channel's optional prefix into a stand-alone archive.
            if rows.is_empty() {
                continue;
            }
            let mut selected = channel.before.clone();
            selected.extend(rows);
            inputs.push((channel.scope.into(), selected));
        }
        let plan = Plan {
            session,
            outcome,
            location: provisional.policy.location,
            frames: Vec::new(),
            gaps,
        };
        let id = provisional.id;
        let start = provisional.prefix.map_or(range.start(), TimeRange::start);
        tokio::task::spawn_blocking(move || frames::encode(id, start, end, plan, inputs))
            .await?
            .map(Some)
    }
}

fn prefix(
    start: DateTime<Utc>,
    duration: Option<TimeDelta>,
) -> Result<Option<TimeRange>, ArchiveError> {
    let Some(span) = duration else {
        return Ok(None);
    };
    if span > MAX_SPAN || span <= TimeDelta::zero() {
        return Err(ArchiveError::Invalid);
    }
    let from = start
        .checked_sub_signed(span)
        .ok_or(ArchiveError::Invalid)?;
    Ok(TimeRange::new(from, start))
}

impl Channel {
    fn freeze(
        stream: &Stream,
        scope: BindingScope,
        prefix: Option<TimeRange>,
        remaining: usize,
    ) -> Result<Self, ArchiveError> {
        let mut channel = Self {
            scope,
            registration: stream.access.clone(),
            before: Vec::new(),
            loss: None,
        };
        let Some(over) = prefix else {
            return Ok(channel);
        };
        if !scope.covers(over) {
            return Err(ArchiveError::Invalid);
        }
        let from = over.start();
        channel.loss = if stream.registered_at > from {
            Some(GapReason::Interrupted)
        } else if stream.evicted_through.is_some_and(|at| at >= from) {
            Some(GapReason::Capacity)
        } else if stream
            .last_skip(Purpose::PreEvent)
            .is_some_and(|at| at >= from)
        {
            Some(GapReason::Sampled)
        } else {
            None
        };
        channel.before = stream
            .buffer
            .iter()
            .filter(|r| from <= r.observed_at && r.observed_at < over.end())
            .take(remaining)
            .copied()
            .collect();
        // Never let the optional prefix consume the whole session budget.
        if channel.before.len() == remaining {
            return Err(ArchiveError::Invalid);
        }
        Ok(channel)
    }

    fn check(
        &self,
        stream: &Stream,
        range: TimeRange,
        prefix: Option<TimeRange>,
        gaps: &mut Vec<Gap>,
    ) -> Result<(), ArchiveError> {
        if !Arc::ptr_eq(&self.registration, &stream.access) || !self.scope.covers(range) {
            return Err(ArchiveError::Conflict);
        }
        if let Some((over, reason)) = prefix.zip(self.loss) {
            gaps.push(Gap { over, reason });
        }
        // A restarted recorder can recover durable rows but not proof of
        // every skipped delivery before it registered again.
        if let Some(over) = TimeRange::new(range.start(), stream.registered_at.min(range.end())) {
            gaps.push(Gap {
                over,
                reason: GapReason::Interrupted,
            });
        }
        if stream
            .last_skip(Purpose::Archive)
            .is_some_and(|at| at >= range.start())
        {
            gaps.push(Gap {
                over: range,
                reason: GapReason::Sampled,
            });
        }
        Ok(())
    }
}
