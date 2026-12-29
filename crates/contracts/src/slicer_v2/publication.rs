//! Slicer supplies private results; Projects owns the durable publication.

use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::PlateId;

/// Maximum number of independently completed plates in one publication.
pub const MAX_ITEMS: usize = 16;

/// Publish results from the same exact Library input to an existing project.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LibraryBatch {
    pub save_id: Uuid,
    pub destination: Uuid,
    pub items: Vec<Item>,
}

/// One exact result and the requested name or explicit re-slice parent.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Item {
    pub job: Uuid,
    pub plate: PlateId,
    /// The editor's display ordinal, not part of exact plate identity.
    pub number: NonZeroU32,
    pub name: String,
    pub parent_revision_id: Option<Uuid>,
}

/// Publish one uploaded original and its selected results together.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceBatch {
    pub save_id: Uuid,
    pub destination: DeviceDestination,
    pub items: Vec<DeviceItem>,
}

/// One device result. There is no pre-existing result branch to extend.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceItem {
    pub job: Uuid,
    pub plate: PlateId,
    pub number: NonZeroU32,
    pub name: String,
}

impl From<DeviceItem> for Item {
    fn from(item: DeviceItem) -> Self {
        Self {
            job: item.job,
            plate: item.plate,
            number: item.number,
            name: item.name,
            parent_revision_id: None,
        }
    }
}

/// The existing writer or a new project at the current Library default.
#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum DeviceDestination {
    Existing { project_id: Uuid },
    New { title: String },
}

/// Exact Library revisions published together, in request order.
#[derive(Serialize)]
pub struct SavedBatch {
    pub project_id: Uuid,
    pub source_revision_id: Uuid,
    pub revisions: Vec<SavedRevision>,
}

/// The permanent revision of one exact private output.
#[derive(Serialize)]
pub struct SavedRevision {
    pub job: Uuid,
    pub plate: PlateId,
    pub revision_id: Uuid,
}
