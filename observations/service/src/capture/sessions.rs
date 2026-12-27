//! Freeze volatile evidence at the event, but do not attach it to a session
//! until its domain owner confirms both identity and recording eligibility.

mod frames;

use std::{collections::HashSet, num::NonZeroU32, sync::Arc};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    observations::{
        capture_v1::{
            Purpose, Revision,
            archives::{MAX_CHANNELS, MAX_RECORDS},
            retention::MAX_PRE_EVENT_SECONDS,
        },
        measurements_v1::{BindingScope, Observation, ProducerAccess, TimeRange},
    },
    storage::objects_v1::LocationId,
};
use uuid::Uuid;

use super::{Recorder, Stream};
use crate::archive::{ArchiveError, Attempt, Chunk, Gap, GapReason, Outcome, Plan, Session};
use crate::store::{Store, policy::Epoch, selection};

/// Release-resolved settings for this attempt, frozen independently of
/// live capture edits and Machines' print recording threshold.
#[derive(Clone, Debug)]
pub struct ArchivePolicy {
    pub location: LocationId,
    pub outcomes: HashSet<Outcome>,
    pub pre_event: Option<TimeDelta>,
    /// Positive time to retain after the confirmed end, independent of graph history.
    pub retention: Option<TimeDelta>,
    pub max_records: NonZeroU32,
}

impl ArchivePolicy {
    fn check(&self) -> Result<(), ArchiveError> {
        if self.max_records.get() > MAX_RECORDS
            || self.retention.is_some_and(|span| span <= TimeDelta::zero())
            || self.pre_event.is_some_and(|span| {
                span <= TimeDelta::zero() || span > TimeDelta::seconds(MAX_PRE_EVENT_SECONDS.into())
            })
        {
            return Err(ArchiveError::Invalid);
        }
        Ok(())
    }
}

/// Process-local evidence, not a durable session, grant or Storage reference.
pub struct Provisional {
    id: Uuid,
    attempt: Attempt,
    start: DateTime<Utc>,
    prefix: Option<TimeRange>,
    policy: ArchivePolicy,
    pub(crate) approval: Option<super::configured::Approval>,
    channels: Vec<Channel>,
}

struct Channel {
    scope: BindingScope,
    registration: Option<Arc<ProducerAccess>>,
    before: Vec<Observation>,
    loss: Option<Gap>,
}

/// A complete selection decision, possibly with explicit coverage gaps.
/// Retain the exact compressed chunks through verification and retries.
pub struct Sealed {
    plan: Plan,
    chunks: Vec<Chunk>,
}

/// Snapshot just the selection facts, not a second sampler. The only
/// borrow is the caller's frozen prefix, never the live recorder.
pub(crate) struct ArchiveRead<'a> {
    provisional: &'a Provisional,
    store: Store,
    epoch: Epoch,
    range: TimeRange,
    scopes: Vec<selection::Channel>,
    remaining: usize,
    plan: Plan,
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
    /// After retirement supply the independently verified closed binding;
    /// the owner will require durable registration and an inactive source.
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
        policy.check()?;
        if self.pending.is_some() || id.is_nil() || !(1..=MAX_CHANNELS).contains(&scopes.len()) {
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
            let stream = self.capture.streams.get(&scope.series);
            let channel = Channel::freeze(stream, scope, start, prefix, remaining)?;
            remaining -= channel.before.len();
            channels.push(channel);
        }
        Ok(Provisional {
            id,
            attempt,
            start,
            prefix,
            policy,
            approval: None,
            channels,
        })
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
        match self.archive_read(provisional, confirmed, outcome, end)? {
            None => Ok(None),
            Some(read) => read.seal().await,
        }
    }

    /// Changes on every policy edit, registration, retirement and reload.
    /// Ordinary polls on other printers need not invalidate an owner snapshot.
    pub(crate) fn archive_revision(&self) -> Revision {
        self.capture.settings.revision
    }

    pub(crate) fn archive_read<'a>(
        &self,
        provisional: &'a Provisional,
        confirmed: Option<Session>,
        outcome: Outcome,
        end: DateTime<Utc>,
    ) -> Result<Option<ArchiveRead<'a>>, ArchiveError> {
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
        let expires_at = provisional
            .policy
            .retention
            .map(|span| end.checked_add_signed(span).ok_or(ArchiveError::Invalid))
            .transpose()?;
        let mut gaps = Vec::new();
        let mut scopes = Vec::new();
        let mut remaining = usize::try_from(provisional.policy.max_records.get())?;
        for channel in &provisional.channels {
            let stream = self.capture.streams.get(&channel.scope.series);
            scopes.push(channel.check(stream, range, &mut gaps)?);
            remaining -= channel.before.len();
        }
        let plan = Plan {
            session,
            outcome,
            expires_at,
            location: provisional.policy.location,
            frames: Vec::new(),
            gaps,
        };
        Ok(Some(ArchiveRead {
            provisional,
            store: self.store.clone(),
            epoch: self.epoch,
            range,
            scopes,
            remaining,
            plan,
        }))
    }
}

impl ArchiveRead<'_> {
    pub(crate) async fn seal(self) -> Result<Option<Sealed>, ArchiveError> {
        let Self {
            provisional,
            store,
            epoch,
            range,
            scopes,
            remaining,
            mut plan,
        } = self;
        let evidence = store
            .archive_inputs(epoch, &scopes, range, provisional.prefix, remaining)
            .await?;
        if evidence.rows.iter().all(Vec::is_empty) {
            return Ok(None);
        }
        if let Some(approval) = &provisional.approval {
            approval.confirm(&provisional.policy).await?;
        }
        plan.gaps.extend(evidence.gaps);
        let mut inputs = Vec::new();
        for (channel, rows) in provisional.channels.iter().zip(evidence.rows) {
            // A different channel's active recording cannot promote this
            // channel's optional prefix into a stand-alone archive.
            if rows.is_empty() {
                continue;
            }
            let mut selected = channel.before.clone();
            selected.extend(rows);
            inputs.push((channel.scope, selected));
        }
        let id = provisional.id;
        let start = provisional.prefix.map_or(range.start(), TimeRange::start);
        tokio::task::spawn_blocking(move || frames::encode(id, start, range.end(), plan, inputs))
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
    let from = start
        .checked_sub_signed(span)
        .ok_or(ArchiveError::Invalid)?;
    Ok(TimeRange::new(from, start))
}

impl Channel {
    fn freeze(
        stream: Option<&Stream>,
        scope: BindingScope,
        start: DateTime<Utc>,
        prefix: Option<TimeRange>,
        remaining: usize,
    ) -> Result<Self, ArchiveError> {
        if !scope.contains(start) {
            return Err(ArchiveError::Conflict);
        }
        let mut channel = Self {
            scope,
            registration: None,
            before: Vec::new(),
            loss: None,
        };
        let Some(stream) = stream else {
            return scope.until.map(|_| channel).ok_or(ArchiveError::Conflict);
        };
        if !stream.consumers.iter().any(|c| c.scope == scope) {
            return Err(ArchiveError::Conflict);
        }
        channel.registration = Some(stream.access.clone());
        let Some(over) = prefix else {
            return Ok(channel);
        };
        channel.freeze_prefix(stream, over, remaining)?;
        Ok(channel)
    }

    fn freeze_prefix(
        &mut self,
        stream: &Stream,
        over: TimeRange,
        remaining: usize,
    ) -> Result<(), ArchiveError> {
        let from = over.start().max(self.scope.from).max(stream.registered_at);
        let Some(over) = TimeRange::new(from, over.end()) else {
            return Ok(());
        };
        self.loss = stream
            .evictions
            .loss(over, GapReason::Capacity)
            .or_else(|| stream.skipped(Purpose::PreEvent, over))
            .map(|reason| Gap { over, reason });
        // An attempt may open during silence. Bound the prefix at that
        // instant, not only at the last arrival or policy change.
        let cutoff = stream.cutoff(over.end());
        if stream
            .buffer
            .iter()
            .any(|r| from <= r.observed_at && r.observed_at < cutoff.min(over.end()))
        {
            self.loss = Some(Gap {
                over,
                reason: GapReason::Capacity,
            });
        }
        let from = from.max(cutoff);
        self.before = stream
            .buffer
            .iter()
            .filter(|r| from <= r.observed_at && r.observed_at < over.end())
            .take(remaining)
            .copied()
            .collect();
        // Never let the optional prefix consume the whole session budget.
        if self.before.len() == remaining {
            return Err(ArchiveError::Invalid);
        }
        Ok(())
    }

    fn check(
        &self,
        stream: Option<&Stream>,
        range: TimeRange,
        gaps: &mut Vec<Gap>,
    ) -> Result<selection::Channel, ArchiveError> {
        if !self.scope.covers(range) {
            return Err(ArchiveError::Conflict);
        }
        let registered_at = match (&self.registration, stream) {
            (None, None) => None,
            (Some(original), Some(current)) if Arc::ptr_eq(original, &current.access) => {
                gaps.extend(self.loss);
                if let Some(reason) = current.skipped(Purpose::Archive, range) {
                    gaps.push(Gap {
                        over: range,
                        reason,
                    });
                }
                Some(current.registered_at)
            }
            _ => return Err(ArchiveError::Conflict),
        };
        Ok(selection::Channel {
            scope: self.scope,
            registered_at,
        })
    }
}
