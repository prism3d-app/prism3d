//! Exact, Admin-selected telemetry topics inside one device namespace.

use std::collections::{BTreeMap, HashSet};

use prism3d_contracts::{
    host::devices_v1::{Capability, Channel, Target},
    observations::measurements_v1::{ChannelId, DeviceId, SourceGeneration},
};
use uuid::Uuid;

use super::{DeviceError, Endpoint, SourceVersion};

// Bound both registry work and the size of the single SUBSCRIBE packet.
const MAX_CHANNELS: usize = 32;
const MAX_TOPIC: usize = 192;

/// One reviewed mapping. Channel identity comes from Host, not the topic.
pub struct Mapping {
    /// Opaque channel ID, persisted with the enrollment.
    pub id: ChannelId,
    /// Only measurements are accepted.
    pub capability: Capability,
    /// Exact topic, including the device scope.
    pub topic: String,
}

/// A validated, non-secret registration for one device and its heartbeat.
pub struct Registration {
    pub(super) version: SourceVersion,
    pub(super) generation: SourceGeneration,
    pub(super) availability: String,
    pub(super) channels: BTreeMap<String, Channel>,
}

impl Registration {
    /// Validate the complete selection before any network activity.
    ///
    /// # Errors
    /// Rejects missing IDs, duplicate routes, wildcard or out-of-scope
    /// topics, reserved namespaces and command capabilities.
    pub fn new(
        version: SourceVersion,
        generation: SourceGeneration,
        device: DeviceId,
        scope: &str,
        availability: String,
        mappings: Vec<Mapping>,
    ) -> Result<Self, DeviceError> {
        let ids = [
            Uuid::from(version.source),
            version.revision.into(),
            generation.into(),
            device.into(),
        ];
        if ids.iter().any(Uuid::is_nil) || !(1..=MAX_CHANNELS).contains(&mappings.len()) {
            return Err(DeviceError::Unsupported);
        }
        if !valid_path(scope) {
            return Err(DeviceError::Forbidden);
        }
        let prefix = format!("{scope}/");
        check_topic(&prefix, &availability)?;
        let channels = Self::routes(device, &prefix, &availability, mappings)?;
        Ok(Self {
            version,
            generation,
            availability,
            channels,
        })
    }

    fn routes(
        device: DeviceId,
        prefix: &str,
        availability: &str,
        mappings: Vec<Mapping>,
    ) -> Result<BTreeMap<String, Channel>, DeviceError> {
        let mut channels = BTreeMap::new();
        let mut seen = HashSet::new();
        for Mapping {
            id,
            capability,
            topic,
        } in mappings
        {
            check_topic(prefix, &topic)?;
            if capability == Capability::Switch || Uuid::from(id).is_nil() {
                return Err(DeviceError::Unsupported);
            }
            let channel = Channel {
                device,
                id,
                capability,
            };
            if topic == availability
                || !seen.insert(channel)
                || channels.insert(topic, channel).is_some()
            {
                return Err(DeviceError::Ambiguous);
            }
        }
        Ok(channels)
    }

    pub(super) fn target(&self, channel: Channel) -> Target {
        Target {
            endpoint: Endpoint {
                source: self.version.source,
                generation: self.generation,
                channel,
            },
            revision: self.version.revision,
        }
    }

    pub(super) fn check_change(&self, next: &Self, same_address: bool) -> Result<(), DeviceError> {
        let unchanged = same_address
            && self.version.source == next.version.source
            && self.channels == next.channels
            && self.availability == next.availability;
        if self.version.revision == next.version.revision
            || (self.generation == next.generation && !unchanged)
        {
            return Err(DeviceError::SourceChanged);
        }
        Ok(())
    }
}

fn check_topic(prefix: &str, topic: &str) -> Result<(), DeviceError> {
    if !topic.starts_with(prefix) || !valid_path(topic) {
        return Err(DeviceError::Forbidden);
    }
    Ok(())
}

fn valid_path(path: &str) -> bool {
    path.len() <= MAX_TOPIC && path.split('/').all(valid_segment)
}

fn valid_segment(segment: &str) -> bool {
    !matches!(segment, "" | "." | "..")
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !matches!(
            segment.to_ascii_lowercase().as_str(),
            "prism3d" | "cmd" | "cmnd" | "command" | "commands" | "set" | "request"
        )
}
