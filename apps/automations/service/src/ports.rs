//! Release-supplied, purpose-limited adapters. Never wire an untrusted
//! caller directly to these ports. They must fail closed if a hold or
//! authoritative owner read cannot be established.

use std::{future::Future, pin::Pin, sync::Arc};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{
        ActionId, Destination, Error, Evidence, Fact, Operation, OutcomeOfDelivery, Problem, Rule,
        Status, Trigger,
    },
    host::identity_v1::Caller,
    observations::{
        capture_v1::RuleInput,
        measurements_v1::{Cursor, HistoryGrant, ReplayReader},
    },
    snapshots_v1::History,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// External identity of one physical installation of the Automations store.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MountGeneration(pub Uuid);

/// One deployment-observed Automations database. The generation identifies
/// the actual mount, not the database UUID, schema, or a value in its backup.
/// Preserve it on ordinary restart and change it on restore or replacement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mount {
    pub history: History,
    pub generation: MountGeneration,
}

/// Deployment's independent decision about the mounted history.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Admission {
    /// Inspect and reconcile receipts, never edit rules or execute them.
    Recovery,
    /// The release has verified lineage, input coverage and receipt recovery.
    Live,
}

/// Independent approval and writer permit for the exact owner mount.
#[must_use = "keep the deployment fence through commit and any delivery"]
pub struct Custody {
    expected: Mount,
    pub(crate) admission: Admission,
    _guard: Box<dyn Send>,
}

impl Custody {
    pub(crate) fn covers(&self, mounted: Mount) -> bool {
        !mounted.generation.0.is_nil() && self.expected == mounted
    }

    /// Retain actual exclusion of restore, overlapping writers and changes
    /// to the deployment decision. Do not reconstruct approval from SQL.
    pub fn from_guard(expected: Mount, admission: Admission, guard: impl Send + 'static) -> Self {
        Self {
            expected,
            admission,
            _guard: Box::new(guard),
        }
    }
}

/// Durable reference only. Neither identifier can authorize an operation.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Authority {
    pub profile: Profile,
    pub grant: GrantRevision,
}

/// Enabling Host profile; never an ingress cookie or a caller object.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Profile(pub Uuid);

/// Host equality token, invalidated on a change of permissions.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantRevision(pub Uuid);

/// Identity of one owner-scoped, commit-ordered feed for an exact trigger.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Feed {
    pub source: FeedId,
    pub timeline: Generation,
}

/// Resource-specific stream identity.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeedId(pub Uuid);

/// Changed before serving reads after divergent restore.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Generation(pub Uuid);

/// Contiguous commit position within the exact feed.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Position(pub u64);

impl Position {
    pub(crate) fn advance(
        self,
        position: Self,
        trigger: Trigger,
        fact: Fact,
    ) -> Result<Self, Problem> {
        if Some(position.0) != self.0.checked_add(1)
            || !matches!(
                (trigger, fact.evidence),
                (Trigger::Job { .. }, Evidence::Job(_))
                    | (Trigger::DryingCompleted { .. }, Evidence::DryingCompleted)
            )
        {
            return Err(Problem::Gap);
        }
        Ok(position)
    }
}

/// Terminal job or recorded completed session, never raw power evidence.
pub trait Records: Send + Sync {
    /// Return the next committed fact or a verified tail. The owner refuses
    /// expired checkpoints and conflicting versions. Revision one is the
    /// original event; later revisions only correct it.
    /// # Errors
    /// Report lost coverage as a gap, not as an empty stream.
    fn next(&self, after: Position) -> Operation<'_, Option<(Position, Fact)>>;
}

/// Scoped live input. The trusted owner supplies the activation tail, never
/// a client cursor. Ordinary recovery uses only the saved checkpoint.
pub enum Input {
    Records {
        feed: Feed,
        tail: Position,
        port: Box<dyn Records>,
    },
    Measurements(Box<Measurements>),
}

/// Scoped recovery grant and matching policy from the registered binding owner.
pub struct Measurements {
    pub policy: RuleInput,
    pub tail: Cursor,
    pub grant: HistoryGrant,
    pub reader: Arc<dyn ReplayReader>,
}

/// A lease for exactly one rule revision, authority, input and configured
/// destination. Keep each check ordered against revocation through Drop.
pub struct Execution {
    pub input: Input,
    pub destination: Box<dyn Notification>,
}

/// A pre-bound destination and revision. No address or arbitrary body.
pub trait Notification: Send + Sync {
    /// Verify the binding through the attempt. Deduplicate by registered
    /// caller, action and destination. Record before external I/O.
    fn send(
        &self,
        action: ActionId,
        fact: Fact,
    ) -> Pin<Box<dyn Future<Output = OutcomeOfDelivery> + Send + '_>>;
}

/// Read-only Host receipt lookup bound to the registered Automations audience.
/// Check the original destination revision even if no longer enabled. Never
/// infer non-delivery from absence, consult a provider or retry an action.
pub trait Receipts: Send + Sync {
    /// Look up this exact attempt under independently verified Host history.
    /// # Errors
    /// Refuse unverifiable scope, history or access rather than reporting absence.
    fn receipt(
        &self,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'_, Option<OutcomeOfDelivery>>;
}

/// Host administration hold for one verified request. Also retain resource
/// fences acquired by `visible` and `input` through disclosure or commit.
pub trait Admin: Send + Sync {
    /// Durable profile and grant revision of this administrator.
    fn authority(&self) -> Authority;

    /// Verify access to this exact historical resource and destination.
    /// # Errors
    /// Reject any unavailable permission check.
    fn visible(&self, rule: Rule) -> Operation<'_, ()>;

    /// Obtain a recovery read only; validate the destination when enabling.
    /// # Errors
    /// Reject missing dependencies, permissions or unverified bindings.
    fn input(&self, status: Status) -> Operation<'_, Input>;
}

/// Trusted Host and owner adapter, held only by release composition.
pub trait Access: Send + Sync {
    /// Obtain the current deployment decision without waiting. The witness
    /// must survive rollback of all owner stores and durably quarantine an
    /// uncertain restore. Never infer approval from a successful receipt scan.
    /// # Errors
    /// Refuse unavailable or unverified custody; there is no default grant.
    fn custody(&self) -> Result<Custody, Error>;

    /// Verify this audience and current Admin permission, retaining the fence.
    /// # Errors
    /// Deny stale callers; never fall back to an open workshop.
    fn admin<'a>(&'a self, caller: &'a Caller) -> Operation<'a, Box<dyn Admin>>;

    /// Revalidate the original enabling grant, exact resource, binding,
    /// required capture policy and destination under a fresh background hold.
    /// # Errors
    /// A replacement or unavailable owner cannot inherit the authorization.
    fn execution(&self, status: Status, authority: Authority) -> Operation<'_, Execution>;

    /// Read current UTC for freshness, never as a substitute for observations.
    fn now(&self) -> DateTime<Utc>;
}
