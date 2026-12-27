//! Concurrent measurements and refreshes can share a still-held source
//! transaction. They must never borrow an individual caller's permission.

use super::{
    Arc, DeviceError, Fence, HomeAssistantDevices, SavedConnection, SourceVersion, Transaction,
    database, store, version,
};

pub(super) struct Reservation {
    version: SourceVersion,
    _transaction: Transaction<'static>,
}

impl Reservation {
    pub(super) fn new(saved: &SavedConnection, tx: Transaction<'static>) -> Arc<Self> {
        Arc::new(Self {
            version: version(saved),
            _transaction: tx,
        })
    }
}

impl HomeAssistantDevices {
    pub(super) async fn fence(&self, saved: &SavedConnection) -> Result<Fence, DeviceError> {
        let reservation = self.reserve(saved).await?;
        let live = self.live.clone().lock_owned().await;
        Ok(Fence { reservation, live })
    }

    async fn reserve(&self, saved: &SavedConnection) -> Result<Arc<Reservation>, DeviceError> {
        // Serialize acquisition, not publication. On SQLite a second BEGIN
        // IMMEDIATE would wait for the first publisher, stalling live polls.
        let mut active = self.reservation.lock().await;
        if let Some(held) = active.upgrade() {
            if held.version != version(saved) {
                return Err(DeviceError::SourceChanged);
            }
            return Ok(held);
        }
        let mut tx = self.pool.begin_fence().await.map_err(database)?;
        if store::current_source(&mut tx, saved.revision)
            .await
            .map_err(database)?
            != Some(saved.source_id)
        {
            return Err(DeviceError::SourceChanged);
        }
        let held = Reservation::new(saved, tx);
        // No cached authority: the last active operation releases the lock.
        *active = Arc::downgrade(&held);
        Ok(held)
    }
}
