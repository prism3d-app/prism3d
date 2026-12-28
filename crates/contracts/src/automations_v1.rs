//! Admin-only rule API. No credential, arbitrary content or equipment operation.

use std::{future::Future, num::NonZeroU64, pin::Pin, time::Duration};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::host::identity_v1::Caller;

pub mod editor;

/// Version of the in-process API, not the database schema.
pub const VERSION: u16 = 1;

macro_rules! identity {
    ($name:ident, $description:literal) => {
        #[doc = $description]
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        pub struct $name(pub Uuid);
    };
}

identity!(RuleId, "Permanent identity of one workshop rule.");
identity!(
    Revision,
    "Optimistic edit token, replaced even on disable/re-enable."
);
identity!(
    ActionId,
    "Stable Host receipt key within the Automations audience."
);
identity!(
    DestinationId,
    "Configured Host destination, never a URL or topic."
);
identity!(
    DestinationRevision,
    "Exact destination version approved at enablement."
);
identity!(
    FactId,
    "Job, completed session or observation identity within one source."
);
identity!(
    Machine,
    "Machine whose recorded jobs or binding may be used."
);
identity!(
    Place,
    "Filament place whose sessions or binding may be used."
);
identity!(
    Binding,
    "Owner's immutable binding revision; not a series grant."
);

/// A changed destination never inherits prior authorization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Destination {
    pub id: DestinationId,
    pub revision: DestinationRevision,
}

/// A terminal outcome recorded by Machines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Outcome {
    Finished,
    Failed,
    Stopped,
}

/// A resource whose owner can explicitly delegate recovery reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Resource {
    Printer(Machine),
    Location(Place),
}

/// Unit is fixed by the compatible measurement capability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Metric {
    Celsius,
    HumidityPercent,
    Watts,
    KilowattHours,
}

/// Compare actual measured samples, never estimates, targets or summaries.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Threshold {
    pub above: f64,
    pub sustained: Duration,
}

/// An independent, instantaneous test at the trigger's recorded time.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ReadingCondition {
    pub resource: Resource,
    pub binding: Binding,
    pub metric: Metric,
    pub above: f64,
}

/// One exact source, with an optional filter on its own evidence.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum Trigger {
    Job {
        machine: Machine,
        outcome: Option<Outcome>,
    },
    DryingCompleted {
        place: Place,
    },
    Reading {
        resource: Resource,
        binding: Binding,
        metric: Metric,
        threshold: Option<Threshold>,
    },
}

/// Enabling always starts a fresh revision at the current input boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Mode {
    Enabled,
    Disabled,
}

/// Complete user-editable configuration. Authority is not an input.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rule {
    pub trigger: Trigger,
    pub condition: Option<ReadingCondition>,
    pub notify: Destination,
    pub mode: Mode,
}

impl Rule {
    /// Describe detector requirements to the owner and editor without changing capture.
    #[must_use]
    pub fn required_capture(
        self,
        id: RuleId,
    ) -> Option<crate::observations::capture_v1::Requirement> {
        use crate::observations::capture_v1::{Required, Requirement};
        (self.condition.is_some() || matches!(self.trigger, Trigger::Reading { .. })).then_some(
            Requirement {
                rule: id.0.into(),
                detail: Required::EveryReading,
            },
        )
    }
}

/// Only the affected rule stops. Never substitute an empty stream on error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
pub enum Problem {
    #[error("the enabling grant or resource permission is no longer valid")]
    Revoked,
    #[error("a required capability, binding or destination is missing or changed")]
    Missing,
    #[error("required capture is off")]
    CaptureDisabled,
    #[error("required capture lacks detail")]
    Insufficient,
    #[error("input continuity or restore history cannot be verified")]
    Gap,
    #[error("automation journal is full; review before enabling a new revision")]
    JournalFull,
    #[error("a required owner is unavailable")]
    Unavailable,
}

/// Current revision and worker status; no execution authority or private payload.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Status {
    pub id: RuleId,
    pub revision: Revision,
    pub rule: Rule,
    pub problem: Option<Problem>,
    pub deadline: Option<DateTime<Utc>>,
}

/// Numeric zero is distinct from absent evidence.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum Evidence {
    Job(Outcome),
    DryingCompleted,
    Measured(f64),
    Unknown,
}

/// Notes only a normalized owner fact, not the job name or device payload.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Fact {
    pub id: FactId,
    pub revision: NonZeroU64,
    pub at: DateTime<Utc>,
    pub evidence: Evidence,
}

/// Why evaluation did not request a notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Skip {
    ConditionFalse,
    Unknown,
    Waiting,
    Interrupted,
    AlreadyNotified,
    /// This sustained interval already tested its gate, even if it failed.
    AlreadyEvaluated,
    Correction,
}

/// Condition decision, independent of Host delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Decision {
    Notify,
    Skip(Skip),
}

/// A single attempt. A lost reply does not prove non-delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OutcomeOfDelivery {
    Delivered,
    Failed,
    Uncertain,
}

/// Stable lookup key for a separate Host receipt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Delivery {
    pub action: ActionId,
    pub outcome: OutcomeOfDelivery,
}

/// Result of the independent test. Never disclose targets or provider payloads.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum ConditionResult {
    Missing,
    Unavailable(Fact),
    Estimated(Fact),
    Stale(Fact),
    NotAbove(Fact),
    Passed(Fact),
}

/// One bounded, redacted explanation, also used for preview.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Evaluation {
    pub fact: Fact,
    pub since: Option<DateTime<Utc>>,
    /// Absent if there was no independent test or the trigger did not fire.
    pub condition: Option<ConditionResult>,
    pub decision: Decision,
}

/// Original configuration and result, including revisions no longer enabled.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Run {
    pub revision: Revision,
    pub rule: Rule,
    pub evaluated_at: DateTime<Utc>,
    pub evaluation: Evaluation,
    pub delivery: Option<Delivery>,
}

/// Stable failures without database internals or external provider messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("current administrator access is required")]
    Forbidden,
    #[error("invalid rule")]
    Invalid,
    #[error("the rule revision changed or does not exist")]
    Conflict,
    #[error("workshop rule limit reached")]
    Limit,
    #[error(transparent)]
    Dependency(#[from] Problem),
    #[error("automation state could not be verified or saved")]
    Store,
}

/// Request-scoped operation. No session survives its originating request.
pub type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// Shared rule operations for a registered Host audience.
pub trait Rules: Send + Sync {
    /// Manage rules without exposing execution, receipt or recovery authority.
    /// # Errors
    /// Refuses unverified callers, resources, installation state or edits.
    fn editor<'a>(
        &'a self,
        caller: &'a Caller,
        catalog: &'a dyn editor::Catalog,
        request: editor::Request,
    ) -> Operation<'a, editor::Reply>;

    /// List current rules after checking administration and resource visibility.
    /// # Errors
    /// Refuses stale authority or unverifiable state.
    fn list<'a>(&'a self, caller: &'a Caller) -> Operation<'a, Vec<Status>>;

    /// Create (`None`) or replace (`Some`) one revision.
    /// # Errors
    /// Refuses stale authority, dependencies, versions or exhausted capacity.
    fn save<'a>(
        &'a self,
        caller: &'a Caller,
        id: RuleId,
        expected: Option<Revision>,
        rule: Rule,
    ) -> Operation<'a, Status>;

    /// Evaluate the next committed inputs without consuming them.
    /// # Errors
    /// Refuses inaccessible, stale or unavailable inputs.
    fn preview<'a>(&'a self, caller: &'a Caller, id: RuleId) -> Operation<'a, Vec<Evaluation>>;

    /// Inspect bounded recent decisions and receipts in commit order.
    /// # Errors
    /// Refuses disclosure if any included resource is no longer authorized.
    fn history<'a>(&'a self, caller: &'a Caller, id: RuleId) -> Operation<'a, Vec<Run>>;
}
