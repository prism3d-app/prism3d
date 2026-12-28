//! File identity survives a save. A plate needs an exact edited input and
//! effective native settings match, even within the same revision.

use prism3d_contracts::slicer_v1::PlateId;
use serde::{Deserialize, Serialize};

use crate::model::{Checksum, Job, Printer, Server, Source, State};

/// Reopening a file never uploads its contents or silently starts a job.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Lookup {
    pub source: Source,
    pub printer: Printer,
    pub server: Server,
    pub plates: Vec<OpenPlate>,
}

/// Use the digest of the deterministic, single-plate input, not the containing ZIP.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenPlate {
    pub id: PlateId,
    pub checksum: Checksum,
    pub settings_digest: Checksum,
}

impl Lookup {
    /// Find completed plates that still describe this editor state.
    #[must_use]
    pub fn current(&self, job: &Job) -> Vec<PlateId> {
        if self.source.file_key() != job.request.source.file_key()
            || self.printer != job.request.printer
            || self.server != job.server
        {
            return Vec::new();
        }
        job.plates
            .iter()
            .filter(|plate| {
                matches!(plate.state, State::Sliced(_))
                    && self.plates.iter().any(|open| {
                        open.id == plate.id
                            && open.checksum == plate.checksum
                            && open.settings_digest == plate.settings_digest
                    })
            })
            .map(|p| p.id)
            .collect()
    }
}
