//! Read-only, fenced access to an already registered detector input.

use std::{future::Future, pin::Pin, sync::Arc};

use super::{Eligibility, Required, Requirement, RuleInput};
use crate::observations::measurements_v1::{
    BindingScope, Cursor, HistoryGrant, ReadError, ReplayError, ReplayReader,
};

/// Current sampling refusals are distinct from breaks in past coverage.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum Error {
    #[error("detector capture is disabled")]
    Disabled,
    #[error("the detector cannot supply the required detail")]
    Insufficient,
    #[error(transparent)]
    Replay(#[from] ReplayError),
}

impl RuleInput {
    /// Require an unbroken window for this exact rule on this binding.
    /// # Errors
    /// Distinguishes an absent dependency, current policy and past loss.
    pub fn every_reading(self, scope: BindingScope, required: Requirement) -> Result<(), Error> {
        if self.binding != scope
            || required.detail != Required::EveryReading
            || self.requirement != required
        {
            return Err(ReplayError::Read(ReadError::Absent).into());
        }
        match self.eligibility {
            Eligibility::Disabled => Err(Error::Disabled),
            Eligibility::TooCoarse => Err(Error::Insufficient),
            Eligibility::Sufficient if self.interrupted => Err(ReplayError::Gap.into()),
            Eligibility::Sufficient => Ok(()),
        }
    }
}

/// Interactive Host writers must never queue behind a Settings operation
/// needing Host. Workers can wait their turn within their shared read budget.
#[derive(Clone, Copy)]
pub enum Access {
    Interactive,
    Background,
}

/// Opaque identity of one continuous detector registration, never a grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window(pub uuid::Uuid);

/// The reader retains the live policy fence through disclosure or settlement.
#[must_use]
pub struct Detector {
    /// Replaced on every registration, even of an otherwise identical series.
    pub window: Window,
    /// Exact registered consumer and requirement.
    pub policy: RuleInput,
    /// Scoped commit boundary, not a graph position.
    pub tail: Cursor,
    /// Requires a fresh matching recovery proof.
    pub reader: Arc<dyn ReplayReader>,
}

/// Bound to a single domain's verifier and the installation's active recorder.
pub trait Recovery: Send + Sync {
    /// Verify the grant before inspecting a binding, then fence the current
    /// eligibility and return its authorized replay boundary.
    /// # Errors
    /// Reject stale, missing, interrupted or unverifiable inputs.
    fn hold<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        requirement: Requirement,
        access: Access,
    ) -> Pin<Box<dyn Future<Output = Result<Detector, Error>> + Send + 'a>>;
}
