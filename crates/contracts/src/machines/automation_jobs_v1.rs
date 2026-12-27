//! Terminal observations for one workshop rule. Neither a Projects print
//! grant nor a printer ID permits this read.

use std::{future::Future, num::NonZeroU64, pin::Pin};

use chrono::{DateTime, Utc};

use super::JobId;
pub use super::replay_v1::{Cursor, History, ReadError, ReplayWindow, VERSION};
use crate::{
    automations_v1::{Outcome, Rule, Status},
    binding::Binding,
    host::automation_access_v1::{AdminHold, RunHold},
};

/// Private to the release adapter for this Automations registration.
pub struct Grant(Binding);

/// Kept by Machines, independent of Host's authorization of the person.
pub struct Verifier(Binding);

/// Wire one pair at startup, never from a persisted rule.
#[must_use]
pub fn bind() -> (Grant, Verifier) {
    let binding = Binding::new();
    (Grant(binding.clone()), Verifier(binding))
}

impl Verifier {
    /// Check the registration before revealing even the presence of a machine.
    /// # Errors
    /// Refuses a different release or consumer.
    pub fn authorize(&self, grant: &Grant) -> Result<(), ReadError> {
        self.0
            .matches(&grant.0)
            .then_some(())
            .ok_or(ReadError::Forbidden)
    }
}

/// One immutable observation. A correction retains the job ID and increases
/// the revision. No operator, filename, provider identity or equipment data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Terminal {
    pub position: u64,
    pub job: JobId,
    pub revision: NonZeroU64,
    pub outcome: Outcome,
    pub at: DateTime<Utc>,
}

/// A bounded, fallible Machines read.
pub type Read<'a, T> = Pin<Box<dyn Future<Output = Result<T, ReadError>> + Send + 'a>>;

/// One exact machine binding and rule revision. The owner keeps the
/// replacement fence through Drop; retain alongside the originating Host hold.
pub trait Feed: Send + Sync {
    /// Verified activation boundary, scoped to this binding and revision.
    fn tail(&self) -> Cursor;

    /// Return exactly the next commit through the admitted tail, or `None`
    /// only at that tail. Never skip to a later retained position.
    /// # Errors
    /// Refuse foreign, expired, unsupported or unverifiable checkpoints.
    fn next(&self, after: Cursor) -> Read<'_, Option<Terminal>>;
}

/// Interactive resource checks only, valid for one Host-admitted operation.
pub trait Administration: Send + Sync {
    /// Check access to the reference, including in historical rules.
    /// # Errors
    /// Refuse non-job scope or denied access.
    fn visible(&self, rule: Rule) -> Result<(), ReadError>;

    /// Verify the selected shared printer for enablement or preview.
    /// A removed or unconfigured printer has no feed.
    /// # Errors
    /// Fail closed on denial, conflicting history or outage.
    fn input(&self, status: Status) -> Read<'_, Option<Box<dyn Feed>>>;
}

/// Machines checks its registration and the exact Host-authorized operation.
/// The trusted release never exposes these capabilities outside that operation.
pub trait Jobs: Send + Sync {
    /// Admit the current administrator, not necessarily the enabler.
    /// # Errors
    /// Refuse a foreign registration or invalid principal.
    fn administer(
        &self,
        grant: &Grant,
        hold: &AdminHold,
    ) -> Result<Box<dyn Administration>, ReadError>;

    /// Open only the input in this enabler's run hold. No other machine,
    /// caller, rule or edit token can be supplied. Missing binding returns `None`.
    /// # Errors
    /// Refuse foreign scope, conflicting history or outage.
    fn execution<'a>(
        &'a self,
        grant: &'a Grant,
        hold: &'a RunHold,
    ) -> Read<'a, Option<Box<dyn Feed>>>;
}
