//! Streaming execution stays separate from serializable worker messages.

use std::{future::Future, pin::Pin};

use serde::Serialize;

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

/// One bounded read, with no file, runtime or transport dependency.
pub type Read<'a> = Pin<Box<dyn Future<Output = Result<usize, Failure>> + Send + 'a>>;

/// One forward-only byte source. Dropping a stream cancels outstanding work
/// and releases its resources. A read error must never look like clean EOF.
pub trait Stream: Send {
    /// Fill at most `buffer.len()` bytes. For a nonempty buffer, return zero
    /// only at clean EOF. Never retain a caller's buffer beyond this read.
    /// # Errors
    /// Return a typed failure on an interrupted or damaged stream.
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Read<'a>;
}

/// Best-effort progress. A slow reader may see only the latest value.
pub type Report<'a> = &'a (dyn Fn(Progress) + Send + Sync);

/// Dropping the invocation cancels the work, including any child process.
pub type Invocation<'a> = Pin<Box<dyn Future<Output = Result<Output, Failure>> + Send + 'a>>;

/// An exact native selection the adapter has curated for discovery.
#[derive(Serialize)]
pub struct CuratedProfile {
    /// Exact maker, model and nozzle.
    pub target: Target,
    /// Exact native settings for the target.
    pub settings: Settings,
    /// The verified preview projection, or none when the editor cannot display one.
    pub preview: Option<Preview>,
}

/// A projection of finished toolpath bytes the editor can display for a verified selection.
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Preview {
    /// Deposition projection for the reviewed stock OrcaSlicer Snapmaker U1 tuple.
    OrcaU1Deposition,
}

/// An engine adapter never chooses another engine or uploads on failure.
pub trait Engine<I: Stream>: Send + Sync {
    /// Check this exact model and native settings against the installed build.
    fn availability(&self, target: &Target, settings: &Settings) -> Availability;

    /// Exact profile selections curated for discovery, not every tuple the adapter can run.
    fn curated_profiles(&self) -> Vec<CuratedProfile> {
        Vec::new()
    }

    /// Slice one immutable plate. Cancellation must discard incomplete work.
    /// # Errors
    /// Return a typed failure instead of a partial file or raw diagnostics.
    fn slice<'a>(&'a self, plate: Plate<I>, report: Report<'a>) -> Invocation<'a>;
}
