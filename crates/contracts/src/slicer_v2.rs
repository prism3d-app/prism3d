//! One plate per invocation. These values travel to a worker, not a printer.

use std::{collections::BTreeMap, num::NonZeroU32};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

mod engine;
pub mod publication;
pub use engine::{CuratedProfile, Engine, Invocation, Preview, Read, Report, Stream};

/// Version of the plate interface, independent of each slicer build.
pub const VERSION: u16 = 2;

/// Stable identity in the editor, independent of plate order.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
pub struct PlateId(pub Uuid);

/// Printer manufacturer, not the author of the file.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Maker {
    BambuLab,
    Prusa,
    Other,
}

/// A model and nozzle suffice even when there is no Machines module.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub maker: Maker,
    pub model: String,
    pub nozzle_microns: NonZeroU32,
}

/// Names refer to the selected slicer's own, versioned profile catalog.
/// They are not paths, command arguments, environment variables or scripts.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profiles {
    pub printer: String,
    pub process: String,
    pub filaments: Vec<String>,
    /// Explicit values in this slicer's native syntax. Resolve against the
    /// installed build's allowlist, never as CLI arguments or profile scripts.
    pub overrides: BTreeMap<String, String>,
}

/// Native profile selection. Never reinterpret one engine's settings as another's.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(
    rename_all = "snake_case",
    tag = "slicer",
    content = "profiles",
    deny_unknown_fields
)]
pub enum Settings {
    BambuStudio(Profiles),
    OrcaSlicer(Profiles),
    PrusaSlicer(Profiles),
    Prism3d(Profiles),
}

/// One verified whole plate, including the editor's unsaved changes. The
/// caller checks the exact byte count and SHA-256 before invoking the engine.
/// `I` can be a browser source or an owner-protected local read lease.
pub struct Plate<I: Stream> {
    pub id: PlateId,
    pub target: Target,
    pub settings: Settings,
    pub encoding: Encoding,
    pub input_bytes: u64,
    pub sha256: [u8; 32],
    pub input: I,
}

/// Encoding of the prepared plate, independent of how it is read.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Encoding {
    ThreeMf,
    Stl,
}

/// Machine-readable cause for an unavailable slicer.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Unavailable {
    NotInstalled,
    Architecture,
    Isolation,
    Landlock { kernel: KernelVersion },
    Seccomp,
    Scratch,
    BackgroundAccess,
    UnsupportedPrinter,
    UnsupportedSettings,
    VersionChanged,
}

/// Observed Linux release, not a substitute for a runtime feature check.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct KernelVersion {
    pub major: u32,
    pub minor: u32,
}

/// Slicer capability for one request. Availability never implies authorization.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Available { version: String },
    Unavailable(Unavailable),
}

/// Completed fraction of a plate, in percent.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(try_from = "u8")]
pub struct Progress(u8);

impl TryFrom<u8> for Progress {
    type Error = Failure;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        (value <= 100)
            .then_some(Self(value))
            .ok_or(Failure::InvalidOutput)
    }
}

/// Thickened features are notes; omitted features are warnings.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    Note,
    Warning,
}

/// Actionable plain text, not a raw process log. Position is in plate coordinates.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub level: Level,
    pub code: String,
    pub text: String,
    pub part: Option<Uuid>,
    pub layer: Option<u32>,
    pub position_microns: Option<[i64; 3]>,
}

/// One entry per filament in native profile order. Total includes support
/// and purge; neither component should be added to it a second time.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct Material {
    pub total_milligrams: Option<u64>,
    pub support_milligrams: Option<u64>,
    pub purge_milligrams: Option<u64>,
}

/// Missing estimates are unknown, not zero. No inventory is consumed.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct Estimates {
    pub print_seconds: Option<u64>,
    pub filaments: Vec<Material>,
}

/// Opaque file format, never an instruction to run the toolpath.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    Gcode,
    Bgcode,
    SlicedThreeMf,
}

/// Result metadata can be shown without retrieving the file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Summary {
    pub format: Format,
    pub estimates: Estimates,
    pub messages: Vec<Message>,
}

/// The receiver must verify a clean EOF at exactly `size`, recording the
/// digest before publication. Returning this value alone is not publication.
pub struct Output {
    pub summary: Summary,
    pub size: u64,
    pub stream: Box<dyn Stream>,
}

/// Stable failures, suitable for presentation without disclosing stderr.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    #[error("slicer unavailable")]
    Unavailable(Unavailable),
    #[error("invalid plate")]
    InvalidInput,
    #[error("invalid slicer result")]
    InvalidOutput,
    #[error("the slicer stopped unexpectedly")]
    Stopped,
    #[error("the plate exceeded a resource limit")]
    Limit,
    #[error("the slicer ran out of scratch space")]
    DiskFull,
    #[error("the slicer ran out of memory")]
    Memory,
    #[error("the slicer used its CPU allowance")]
    Cpu,
    #[error("a sliced file is too large")]
    FileSize,
    #[error("the plate took too long")]
    Timeout,
    #[error("access could not be verified")]
    Access,
}
