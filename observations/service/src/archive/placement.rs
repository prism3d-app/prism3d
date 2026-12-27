//! A Storage write can be published before its archive is linked. Only
//! Observations can authorize moving that exact frame as an independent unit.

use std::{collections::HashSet, sync::Mutex};

use prism3d_contracts::storage::objects_v1::ObjectRef;
use uuid::Uuid;

use super::ArchiveError;
use crate::Observations;

// Keep the exclusion list in a maintenance query bounded even if transfers stall.
const MAX_HELD: usize = 256;

/// A release-local exclusion on one immutable archive, not a Storage grant.
/// Keep it through the protected operation, including late I/O. Reacquire
/// after a copy and before switching the authoritative backing.
#[must_use]
pub struct TransferPermit<'a> {
    _hold: Hold<'a>,
    reference: ObjectRef,
}

impl TransferPermit<'_> {
    /// Exact version to pass to the owner's registered Storage port.
    #[must_use]
    pub fn reference(&self) -> ObjectRef {
        self.reference
    }
}

// Only the installation's single owner participates. The release still
// holds deployment custody and drains workers before replacing that owner.
#[derive(Default)]
pub(crate) struct Placements(Mutex<HashSet<Uuid>>);

pub(super) struct Hold<'a> {
    placements: &'a Placements,
    id: Uuid,
}

impl Placements {
    pub(super) fn hold(&self, id: Uuid) -> Result<Hold<'_>, ArchiveError> {
        let mut held = self.0.lock().expect("archive placement registry");
        if held.len() >= MAX_HELD || !held.insert(id) {
            return Err(ArchiveError::Conflict);
        }
        Ok(Hold {
            placements: self,
            id,
        })
    }

    pub(super) fn busy(&self) -> Vec<Uuid> {
        self.0
            .lock()
            .expect("archive placement registry")
            .iter()
            .copied()
            .collect()
    }
}

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        self.placements
            .0
            .lock()
            .expect("archive placement registry")
            .remove(&self.id);
    }
}

impl Observations {
    /// Check the complete owner publication, not an individual write receipt
    /// or cached snapshot pin. The trusted release must also verify the exact
    /// policy assignment, location and installation before moving bytes.
    ///
    /// # Errors
    /// Refuse an unfinished or expired session, another frame or content,
    /// a competing unlink or transfer, or an unverifiable owner record.
    pub async fn authorize_transfer(
        &self,
        id: Uuid,
        ordinal: u32,
        reference: ObjectRef,
    ) -> Result<TransferPermit<'_>, ArchiveError> {
        let hold = self.placements.hold(id)?;
        let published = self.store.transfer_publication(id).await?;
        if published.objects.get(usize::try_from(ordinal)?) != Some(&reference) {
            return Err(ArchiveError::Conflict);
        }
        Ok(TransferPermit {
            _hold: hold,
            reference,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exhausted_placement_slots_reopen_when_a_permit_drops() {
        let placements = Placements::default();
        let mut permits: Vec<_> = (0..MAX_HELD)
            .map(|_| placements.hold(Uuid::new_v4()).unwrap())
            .collect();
        let next = Uuid::new_v4();
        assert!(matches!(placements.hold(next), Err(ArchiveError::Conflict)));
        permits.pop();
        assert!(placements.hold(next).is_ok());
    }
}
