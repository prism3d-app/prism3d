//! Execution mechanics are separate from the serializable worker messages.

use std::{future::Future, pin::Pin};

use super::{Availability, Failure, Output, Plate, Progress, Settings, Target, Unavailable};

impl Availability {
    /// Recheck a queued invocation without silently replacing its pinned build.
    /// # Errors
    /// A missing build requires a new slice; a temporary outage retains its cause.
    pub fn require_version(&self, pinned: &str) -> Result<(), Failure> {
        match self {
            Self::Available { version } if version == pinned => Ok(()),
            Self::Available { .. } | Self::Unavailable(Unavailable::NotInstalled) => {
                Err(Failure::Unavailable(Unavailable::VersionChanged))
            }
            Self::Unavailable(reason) => Err(Failure::Unavailable(*reason)),
        }
    }
}

/// Best-effort progress. A slow reader may see only the latest value.
pub type Report<'a> = &'a (dyn Fn(Progress) + Send + Sync);

/// Dropping the invocation cancels the work, including any child process.
pub type Invocation<'a> = Pin<Box<dyn Future<Output = Result<Output, Failure>> + Send + 'a>>;

/// An engine adapter never chooses another engine or uploads on failure.
pub trait Engine: Send + Sync {
    /// Check this exact model and native settings against the installed build.
    fn availability(&self, target: &Target, settings: &Settings) -> Availability;

    /// Slice one immutable plate. Cancellation must discard incomplete work.
    /// # Errors
    /// Return a typed failure instead of a partial file or raw diagnostics.
    fn slice<'a>(&'a self, plate: Plate, report: Report<'a>) -> Invocation<'a>;
}
