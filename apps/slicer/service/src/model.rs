//! Durable decisions. In particular, progress and late results belong to an
//! attempt, not just a plate ID that might also appear in the next run.

use std::collections::HashSet;

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::slicer_v2::{
    CuratedProfile, Encoding, Failure, Maker, PlateId, Progress, Settings, Summary, Target,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{Error, ports::Owner};

/// Temporary copies expire from the end of a job, not from the upload.
pub const RETENTION: TimeDelta = TimeDelta::hours(24);
// Whole-plate transfers are streamed. Bound the submission across all
// plates, and each result independently of the native scratch quota.
pub(crate) const INPUT_BYTES: usize = 1024 * 1024 * 1024;
pub(crate) const OUTPUT_BYTES: u64 = 512 * 1024 * 1024;
// Bound the worker's uninterrupted run of plates and the size of the status document.
pub(crate) const PLATES: usize = 16;
// The OrcaSlicer calibration project has 446 settings in about 45 KiB.
// Budget the complete selection rather than guessing a fixed property count.
pub(crate) const SETTINGS_BYTES: usize = 128 * 1024;

macro_rules! id {
    ($name:ident, $doc:literal) => {
        #[doc = $doc]
        #[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
        pub struct $name(pub Uuid);
    };
}

id!(
    JobId,
    "One submission, reused only for an identical lost-reply retry."
);
id!(ProjectId, "An exact Library project.");
id!(FileId, "The logical file across saves.");
id!(
    RevisionId,
    "An exact Library revision, never the head of a file."
);
id!(PrinterId, "A connected printer, only in the full release.");
id!(
    DraftId,
    "The browser's private, persistent handle for a local file."
);
id!(
    Attempt,
    "A run generation. Old tabs cannot cancel a later retry."
);

/// File identity for re-opening a job and checking current access.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Source {
    Device(DraftId),
    Library {
        project: ProjectId,
        file: FileId,
        revision: RevisionId,
    },
}

impl Source {
    pub(crate) fn file_key(self) -> String {
        match self {
            Self::Device(draft) => format!("draft:{}", draft.0),
            Self::Library { project, file, .. } => format!("{}:{}", project.0, file.0),
        }
    }
}

/// The browser cannot ask the server to run the browser engine.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Server {
    BambuStudio,
    PrusaSlicer,
    OrcaSlicer,
}

impl Server {
    pub(crate) fn default_for(maker: Maker) -> Self {
        match maker {
            Maker::BambuLab => Self::BambuStudio,
            Maker::Prusa => Self::PrusaSlicer,
            Maker::Other => Self::OrcaSlicer,
        }
    }

    pub(crate) fn validate(self, settings: &Settings) -> Result<(), Error> {
        let profiles = match (self, settings) {
            (Self::BambuStudio, Settings::BambuStudio(p))
            | (Self::PrusaSlicer, Settings::PrusaSlicer(p))
            | (Self::OrcaSlicer, Settings::OrcaSlicer(p)) => p,
            _ => return Err(Error::Invalid),
        };
        if profiles.filaments.is_empty()
            || profiles.filaments.len() > 16
            || serde_json::to_vec(settings)?.len() > SETTINGS_BYTES
            || profiles
                .overrides
                .iter()
                .any(|(name, value)| !setting(name, value))
            || [&profiles.printer, &profiles.process]
                .into_iter()
                .chain(&profiles.filaments)
                .any(|value| !valid_name(value))
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

// The adapter must additionally allowlist each name and value against
// its pinned schema. Block executable hooks even before dispatch.
fn setting(name: &str, value: &str) -> bool {
    let key = name.to_ascii_lowercase().replace('_', "");
    valid_name(name)
        && !value.contains(char::is_control)
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !["script", "gcode", "postprocess", "command", "hook"]
            .iter()
            .any(|blocked| key.contains(blocked))
}

// Names are catalog selectors, never paths or command lines.
fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 256 && !name.contains(char::is_control)
}

/// A connected ID selects preferences. It is not evidence of live state or authority.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Printer {
    pub connected: Option<PrinterId>,
    pub target: Target,
}

impl Printer {
    pub(crate) fn validate(&self) -> Result<(), Error> {
        (valid_name(&self.target.model) && self.connected.is_none_or(|id| !id.0.is_nil()))
            .then_some(())
            .ok_or(Error::Invalid)
    }
}

/// One exact, installed native selection offered to the editor.
#[derive(Serialize)]
pub(crate) struct Profile {
    pub server: Server,
    pub version: String,
    #[serde(flatten)]
    pub curated: CuratedProfile,
}

/// Metadata for an exact request. The selected engine must match the settings tag.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: JobId,
    pub source: Source,
    pub printer: Printer,
    pub choice: Option<Server>,
    pub settings: Settings,
}

/// Integrity evidence, not an access token.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Checksum(pub [u8; 32]);

impl Checksum {
    pub(crate) fn of(bytes: &[u8]) -> Self {
        Self(Sha256::digest(bytes).into())
    }
}

/// One selected plate, not an entire multi-printer plan.
pub struct Upload {
    pub plate: PlateId,
    pub encoding: Encoding,
    pub settings: Option<Settings>,
    pub input_bytes: u64,
    pub checksum: Checksum,
    pub stream: Box<dyn prism3d_contracts::storage::objects_v1::ByteStream>,
}

/// Summary and exact digest of one published file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ResultFile {
    pub summary: Summary,
    pub checksum: Checksum,
    pub size: u64,
}

/// An edit invalidates the old input. A manual cancellation is retryable.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Waiting,
    Running(Progress),
    Sliced(ResultFile),
    Failed(Failure),
    Cancelled,
    Edited,
    Superseded,
    /// Restored metadata has no temporary payload. A fresh slice is required.
    SliceAgain,
}

impl State {
    pub(crate) fn pending(&self) -> bool {
        matches!(self, Self::Waiting | Self::Running(_))
    }
}

/// Durable status of one immutable plate input.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PlateStatus {
    pub id: PlateId,
    pub encoding: Encoding,
    pub checksum: Checksum,
    pub input_bytes: u64,
    pub settings: Settings,
    pub settings_digest: Checksum,
    pub restarted: bool,
    pub state: State,
}

/// Job status is derived, so it cannot diverge from the individual plates.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Waiting,
    Running,
    Sliced,
    Mixed,
    Failed,
    Cancelled,
}

/// One submitter's private job. A retry never mutates the request.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Job {
    pub request: Request,
    pub server: Server,
    pub version: String,
    pub attempt: Attempt,
    pub submitted: DateTime<Utc>,
    pub expires: Option<DateTime<Utc>>,
    pub plates: Vec<PlateStatus>,
}

impl Job {
    /// The progress screen can always inspect successful plates in a mixed run.
    #[must_use]
    pub fn phase(&self) -> Phase {
        let mut sliced = 0;
        let mut failed = 0;
        let mut waiting = false;
        for plate in &self.plates {
            match plate.state {
                State::Waiting => waiting = true,
                State::Running(_) => return Phase::Running,
                State::Sliced(_) => sliced += 1,
                State::Failed(_) => failed += 1,
                State::Cancelled | State::Edited | State::Superseded | State::SliceAgain => {}
            }
        }
        if waiting {
            Phase::Waiting
        } else if sliced == self.plates.len() {
            Phase::Sliced
        } else if failed == self.plates.len() {
            Phase::Failed
        } else if sliced + failed == 0 {
            Phase::Cancelled
        } else {
            Phase::Mixed
        }
    }

    pub(crate) fn finish(&mut self, now: DateTime<Utc>) {
        if self.expires.is_none() && !self.plates.iter().any(|p| p.state.pending()) {
            self.expires = Some(now + RETENTION);
        }
    }

    pub(crate) fn change(&mut self, command: Change, now: DateTime<Utc>) -> Result<(), Error> {
        match command {
            Change::Cancel => {
                for plate in self.plates.iter_mut().filter(|p| p.state.pending()) {
                    plate.state = State::Cancelled;
                }
            }
            Change::Edit(id) => {
                let plate = self.plate(id)?;
                if !matches!(
                    plate.state,
                    State::Sliced(_) | State::Superseded | State::SliceAgain
                ) {
                    plate.state = State::Edited;
                }
            }
            Change::Retry => {
                if self.expires.is_none()
                    || self.plates.iter().any(|plate| {
                        matches!(
                            plate.state,
                            State::Failed(Failure::Unavailable(
                                prism3d_contracts::slicer_v2::Unavailable::VersionChanged
                            ))
                        )
                    })
                {
                    return Err(Error::Conflict);
                }
                for plate in self
                    .plates
                    .iter_mut()
                    .filter(|p| matches!(p.state, State::Cancelled | State::Failed(_)))
                {
                    plate.state = State::Waiting;
                    plate.restarted = false;
                }
                if !self.plates.iter().any(|p| p.state.pending()) {
                    return Err(Error::Conflict);
                }
                self.expires = None;
                self.attempt = Attempt(Uuid::new_v4());
            }
        }
        self.finish(now);
        Ok(())
    }

    pub(crate) fn plate(&mut self, id: PlateId) -> Result<&mut PlateStatus, Error> {
        self.plates
            .iter_mut()
            .find(|p| p.id == id)
            .ok_or(Error::Missing)
    }
}

/// Commands always name the observed attempt.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Cancel,
    Edit(PlateId),
    Retry,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Record {
    pub owner: Owner,
    pub job: Job,
}

pub(crate) fn validate(plates: &[PlateStatus]) -> Result<(), Error> {
    if !(1..=PLATES).contains(&plates.len()) {
        return Err(Error::Invalid);
    }
    let mut ids = HashSet::new();
    let mut budget = INPUT_BYTES as u64;
    for plate in plates {
        if !ids.insert(plate.id) || plate.input_bytes == 0 {
            return Err(Error::Invalid);
        }
        budget = budget.checked_sub(plate.input_bytes).ok_or(Error::Limit)?;
    }
    Ok(())
}

impl PlateStatus {
    pub(crate) fn describe(
        id: PlateId,
        encoding: Encoding,
        settings: Settings,
        input_bytes: u64,
        checksum: Checksum,
    ) -> Result<Self, Error> {
        Ok(Self {
            id,
            encoding,
            input_bytes,
            checksum,
            settings_digest: Checksum::of(&serde_json::to_vec(&settings)?),
            settings,
            restarted: false,
            state: State::Waiting,
        })
    }
}
