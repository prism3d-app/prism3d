//! Capture one complete registry snapshot and publish its normalized samples.

use super::{
    Catalog, DeviceError, DevicePoll, HomeAssistantDevices, Snapshot, bounded, provider, version,
};

impl HomeAssistantDevices {
    /// Poll from the Host refresh owner, including after disconnect. This
    /// never retries a command or treats a failed configuration as absent.
    ///
    /// # Errors
    /// Returns a source, registry or transport failure; on a failed poll the
    /// live slots for that version record the outage.
    pub async fn refresh(&self) -> Result<Option<Catalog>, DeviceError> {
        self.probe(false)
            .await?
            .map(|poll| poll.catalog)
            .transpose()
    }

    /// One correlated snapshot for the trusted Host publisher. Never look
    /// up samples one at a time after releasing the refresh lock.
    ///
    /// # Errors
    /// Refuses an unverifiable source fence. Inspect `catalog` for probe errors.
    pub async fn poll(&self) -> Result<Option<DevicePoll>, DeviceError> {
        self.probe(true).await
    }

    async fn probe(&self, publishing: bool) -> Result<Option<DevicePoll>, DeviceError> {
        let Some((_probe, saved)) = self.begin_probe().await? else {
            return Ok(None);
        };
        let result = Snapshot::read(&saved.credentials).await.map_err(provider);
        let mut fence = bounded(self.fence(&saved)).await?;
        let now = (self.clock)();
        let mut samples = Vec::new();
        let catalog = fence.live.refresh(
            version(&saved),
            self.generation(&saved),
            result,
            now,
            &mut samples,
        );
        let mut poll = DevicePoll::new(catalog, now, samples);
        fence.live.route(&mut poll, publishing);
        Ok(Some(poll))
    }
}
