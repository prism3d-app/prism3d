//! Admin display data only. A choice is not a binding or permission to send.

use super::{
    DeviceError, HomeAssistantDevices, SourceGeneration, SourceVersion, bounded, provider, version,
};
use crate::{client, devices};

/// Power setup snapshot for the trusted release's Admin picker.
pub struct PowerChoices {
    /// Canonical saved address for display, never the access token.
    pub source: String,
    /// Exact source and credential revision used for discovery.
    pub version: SourceVersion,
    /// Device namespace shared with the live provider.
    pub generation: SourceGeneration,
    /// Labelled devices and channels keyed by stable registry UUIDs.
    pub devices: Vec<devices::Device>,
}

impl HomeAssistantDevices {
    /// Probe the saved manual source without changing live observations.
    /// The release must verify the original Admin before and after this wait.
    ///
    /// # Errors
    /// Refuses managed connections, ambiguous ownership, outages and a source
    /// change while waiting for Core.
    pub async fn power_choices(&self) -> Result<Option<PowerChoices>, DeviceError> {
        if self.supervisor.is_some() {
            return Err(DeviceError::Unsupported);
        }
        let Some((_probe, saved)) = self.begin_probe().await? else {
            return Ok(None);
        };
        let result = client::registry::power_choices(&saved.credentials).await;
        let _fence = bounded(self.fence(&saved)).await?;
        Ok(Some(PowerChoices {
            version: version(&saved),
            generation: self.generation(&saved),
            source: saved.credentials.url,
            devices: result.map_err(provider)?,
        }))
    }
}
