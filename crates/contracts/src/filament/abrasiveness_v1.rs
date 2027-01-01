//! Filament's retained material evidence for an exact recorded FDM job.
//! This read cannot move stock, inspect current holders, or operate a machine.

use std::{future::Future, pin::Pin};

use serde::{Deserialize, Serialize};

use super::ledger_v1::{AttributionRevision, UsageKey};
use crate::{
    binding::Binding,
    machines::{JobId, MachineId},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Material {
    pub color_id: String,
    pub catalog_version: String,
    /// The material is identified but the catalog has no answer.
    pub answer: Option<Answer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub abrasive: bool,
    pub basis: Basis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Basis {
    Sourced {
        source: String,
        url: Option<String>,
        quote: Option<String>,
    },
    Rule {
        rule: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageEvidence {
    pub key: UsageKey,
    pub revision: AttributionRevision,
    /// Unresolved material or an attribution saved before wear evidence existed.
    pub material: Option<Material>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ReadError {
    #[error("this caller is not bound to the Filament wear evidence owner")]
    Forbidden,
    #[error("Filament wear evidence is unavailable")]
    Unavailable,
}

/// Only the registered Machines reader receives this process-local grant.
///
/// ```compile_fail
/// use prism3d_contracts::filament::abrasiveness_v1::MachinesWearGrant;
/// let forged = MachinesWearGrant(Default::default());
/// ```
pub struct MachinesWearGrant(Binding);
pub struct FilamentWearAccess(Binding);

/// The release binds the installed Machines reader to its own Filament owner.
pub fn bind_wear_reader() -> (MachinesWearGrant, FilamentWearAccess) {
    let binding = Binding::new();
    (
        MachinesWearGrant(binding.clone()),
        FilamentWearAccess(binding),
    )
}

impl FilamentWearAccess {
    pub fn authorize(&self, grant: &MachinesWearGrant) -> Result<(), ReadError> {
        if self.0.matches(&grant.0) {
            Ok(())
        } else {
            Err(ReadError::Forbidden)
        }
    }
}

pub trait WearReader: Send + Sync {
    /// Read retained usage facts, not a single job-wide classification. An empty successful
    /// answer does not prove non-abrasive material. An unavailable owner reports `Unavailable`.
    fn evidence<'a>(
        &'a self,
        grant: &'a MachinesWearGrant,
        machine: MachineId,
        job: JobId,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<UsageEvidence>, ReadError>> + Send + 'a>>;
}
