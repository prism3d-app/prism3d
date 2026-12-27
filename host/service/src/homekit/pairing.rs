//! The PIN is used once by Pair Setup. All subsequent connections use
//! mutual Pair Verify with the exact authenticated accessory key and ID.

use std::{fmt, net::SocketAddrV4, time::Duration};

use hap_crypto::{
    AccessoryPairing, ControllerKeypair, CryptoError, PairSetupClient, PairSetupStep,
    PairVerifyClient, PairVerifyStep,
};
use hap_tlv8::{Tlv8Map, Tlv8Writer};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{Channel, Endpoint, Target},
    },
    observations::measurements_v1::{ChannelId, DeviceId, SourceGeneration},
};
use serde::{Deserialize, Serialize};
use tokio::time::timeout;
use uuid::Uuid;

use super::{
    quarantine::Quarantine,
    sensors::{Registry, Sensor},
    wire::Wire,
};
use crate::SettingsKey;

// Allow the accessory time for SRP; never repeat a failed PIN attempt.
const SETUP_WAIT: Duration = Duration::from_secs(30);
const IDENTIFIER: u8 = 1;
const PUBLIC_KEY: u8 = 3;
const ERROR: u8 = 7;
const STATE: u8 = 6;
const PERMISSIONS: u8 = 11;

/// Safe diagnostics for Host. Never forward peer text, TLVs or keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("invalid HomeKit endpoint or registration")]
    InvalidTarget,
    #[error("the accessory is paired or unavailable for pairing")]
    Conflict,
    #[error("the setup code or accessory proof was rejected")]
    Rejected,
    #[error("the saved pairing could not be opened")]
    Credentials,
    #[error("the accessory did not authenticate the saved pairing")]
    Stale,
    #[error("the accessory did not return a valid HomeKit response")]
    InvalidResponse,
    #[error("the accessory could not be reached")]
    Unavailable,
    #[error("other pairings may be affected; no controller was removed")]
    Shared,
    #[error("the enrollment changed")]
    Changed,
    #[error(transparent)]
    Bindings(#[from] prism3d_contracts::host::source_bindings_v1::SourceChangeError),
    #[error("the accessory may have changed its pairings; reconcile before continuing")]
    Uncertain,
}

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::Unavailable
    }
}

/// Manually selected HAP/IP endpoint. No DNS, redirects or multicast scan.
#[derive(Clone, Copy)]
pub struct Connection(pub(super) SocketAddrV4);

impl Connection {
    /// Check the destination before any I/O, including reconnects.
    ///
    /// # Errors
    /// Requires a private unicast address and a non-privileged port.
    pub fn new(address: SocketAddrV4) -> Result<Self, Error> {
        if !address.ip().is_private()
            || matches!(address.ip().octets()[3], 0 | 255)
            || address.port() < 1024
        {
            return Err(Error::InvalidTarget);
        }
        Ok(Self(address))
    }
}

/// Only encrypted snapshots cross the Host storage boundary. Discovery
/// pins service and characteristic identity before a binding may be saved.
#[derive(Serialize, Deserialize)]
pub(super) struct Pairing {
    controller: Uuid,
    seed: [u8; 32],
    accessory: String,
    public_key: [u8; 32],
    pub registry: Option<Registry>,
    pub quarantine: Option<Quarantine>,
}

impl fmt::Debug for Pairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Pairing(..)")
    }
}

/// Host assigns fresh opaque IDs for each new pairing, not each reconnect.
#[derive(Debug, Clone, Copy)]
pub struct Registration {
    pub version: SourceVersion,
    pub generation: SourceGeneration,
    pub device: DeviceId,
    pub channel: ChannelId,
}

impl Registration {
    pub(super) fn target(self, sensor: Sensor) -> Target {
        Target {
            endpoint: Endpoint {
                source: self.version.source,
                generation: self.generation,
                channel: Channel {
                    device: self.device,
                    id: self.channel,
                    capability: sensor.capability(),
                },
            },
            revision: self.version.revision,
        }
    }

    fn context(self, connection: Connection) -> Result<String, Error> {
        let ids = [
            Uuid::from(self.version.source),
            self.version.revision.into(),
            self.generation.into(),
            self.device.into(),
            self.channel.into(),
        ];
        if ids.iter().any(Uuid::is_nil) {
            return Err(Error::InvalidTarget);
        }
        let identity = ids.map(|id| id.to_string()).join("|");
        Ok(format!("prism3d.homekit.v1|{}|{identity}", connection.0))
    }
}

impl Pairing {
    pub(super) async fn setup(
        registration: Registration,
        connection: Connection,
        code: &str,
        key: &SettingsKey,
    ) -> Result<Vec<u8>, Error> {
        registration.context(connection)?;
        if code.len() != 8
            || !code.bytes().all(|b| b.is_ascii_digit())
            || code.bytes().all(|b| b == code.as_bytes()[0])
            || matches!(code, "12345678" | "87654321")
        {
            return Err(Error::Rejected);
        }
        let controller = Uuid::new_v4();
        let identity = ControllerKeypair::generate(controller.to_string());
        let seed = identity.seed();
        let peer = timeout(SETUP_WAIT, setup(connection, identity, code.to_owned()))
            .await
            .or(Err(Error::Uncertain))??;
        Self {
            controller,
            seed,
            accessory: peer.pairing_id,
            public_key: peer.ltpk,
            registry: None,
            quarantine: None,
        }
        .seal(registration, connection, key)
        .or(Err(Error::Uncertain))
    }

    pub(super) fn seal(
        &self,
        registration: Registration,
        connection: Connection,
        key: &SettingsKey,
    ) -> Result<Vec<u8>, Error> {
        let context = registration.context(connection)?;
        let plaintext = serde_json::to_vec(self).or(Err(Error::Credentials))?;
        key.seal_bytes(context.as_bytes(), &plaintext)
            .ok_or(Error::Credentials)
    }

    pub(super) fn open(
        registration: Registration,
        connection: Connection,
        key: &SettingsKey,
        sealed: &[u8],
    ) -> Result<Self, Error> {
        // Two sensors and fixed-size keys fit comfortably inside this bound.
        if sealed.len() > 4096 {
            return Err(Error::Credentials);
        }
        let context = registration.context(connection)?;
        let plaintext = key
            .open_bytes(context.as_bytes(), sealed)
            .ok_or(Error::Credentials)?;
        serde_json::from_slice(&plaintext).or(Err(Error::Credentials))
    }

    pub(super) async fn connect(&self, connection: Connection) -> Result<Wire, Error> {
        let mut wire = Wire::connect(connection).await?;
        let controller = ControllerKeypair::from_seed(self.controller.to_string(), self.seed);
        let accessory = AccessoryPairing {
            pairing_id: self.accessory.clone(),
            ltpk: self.public_key,
        };
        let mut verify = PairVerifyClient::new(&controller, &accessory);
        let mut request = verify.start();
        let mut expected = 2;
        loop {
            let reply = wire.request("/pair-verify", &request).await?;
            verify_response(&reply, expected)?;
            match verify.handle(&reply).map_err(verification_error)? {
                PairVerifyStep::Send(next) => {
                    request = next;
                    expected = 4;
                }
                PairVerifyStep::Done(keys) => {
                    wire.secure(keys);
                    return Ok(wire);
                }
            }
        }
    }

    pub(super) async fn exclusive(&self, connection: Connection) -> Result<Wire, Error> {
        let mut wire = self.connect(connection).await?;
        let list = pairing_request(5, None);
        let reply = wire.request("/pairings", &list).await?;
        let pairing = acknowledgement(&reply)?;
        let controller = ControllerKeypair::from_seed(self.controller.to_string(), self.seed);
        // HAP can evict non-admin peers on last-admin removal. Accept only
        // the unambiguous singleton reply, not a list containing our ID.
        if pairing.items().len() != 4
            || pairing.get(IDENTIFIER) != Some(controller.id.as_bytes())
            || pairing.get(PUBLIC_KEY) != Some(&controller.ltpk())
            || pairing.get(PERMISSIONS) != Some(&[1])
        {
            return Err(Error::Shared);
        }
        Ok(wire)
    }

    pub(super) async fn remove(&self, mut wire: Wire) -> Result<(), Error> {
        let request = pairing_request(4, Some(&self.controller.to_string()));
        let reply = wire
            .request("/pairings", &request)
            .await
            .or(Err(Error::Uncertain))?;
        let result = acknowledgement(&reply).or(Err(Error::Uncertain))?;
        if result.items().len() != 1 {
            return Err(Error::Uncertain);
        }
        Ok(())
    }
}

// A transient refusal or damaged message must not permanently quarantine
// an otherwise valid enrollment. Neither can establish a session.
fn verify_response(bytes: &[u8], expected: u8) -> Result<(), Error> {
    let response = Tlv8Map::parse(bytes).or(Err(Error::InvalidResponse))?;
    if response.get(STATE) != Some(&[expected]) {
        return Err(Error::InvalidResponse);
    }
    match response.get(ERROR) {
        None => Ok(()),
        Some([2]) => Err(Error::Stale), // kTLVError_Authentication
        Some(_) => Err(Error::Unavailable),
    }
}

fn verification_error(error: CryptoError) -> Error {
    match error {
        CryptoError::Signature | CryptoError::Aead => Error::Stale,
        _ => Error::InvalidResponse,
    }
}

async fn setup(
    connection: Connection,
    controller: ControllerKeypair,
    code: String,
) -> Result<AccessoryPairing, Error> {
    let mut wire = Wire::connect(connection).await?;
    // SRP exponentiation must not monopolize a reactor worker.
    let mut client = tokio::task::spawn_blocking(move || PairSetupClient::new(&code, controller))
        .await
        .or(Err(Error::Unavailable))?
        .or(Err(Error::Rejected))?;
    let mut request = client.start();
    for step in [2, 4, 6] {
        let response = wire.request("/pair-setup", &request).await;
        // M5 discloses our signed controller identity. A lost or invalid
        // M6 is not evidence that the accessory stayed unpaired.
        let response = if step == 6 {
            response.or(Err(Error::Uncertain))?
        } else {
            response?
        };
        if step == 2 {
            let reply = Tlv8Map::parse(&response).or(Err(Error::InvalidResponse))?;
            if reply.get(ERROR).is_some() {
                return Err(Error::Conflict);
            }
            if reply.get(PUBLIC_KEY).map(<[u8]>::len) != Some(384) {
                return Err(Error::InvalidResponse);
            }
        }
        let failed = if step == 6 {
            Error::Uncertain
        } else {
            Error::Rejected
        };
        let (next, result) = tokio::task::spawn_blocking(move || {
            let result = client.handle(&response);
            (client, result)
        })
        .await
        .or(Err(failed))?;
        client = next;
        match result.or(Err(failed))? {
            PairSetupStep::Send(next) => request = next,
            PairSetupStep::Done(peer) if peer.pairing_id.len() == 17 => return Ok(peer),
            PairSetupStep::Done(_) => return Err(Error::Uncertain),
        }
    }
    Err(Error::Uncertain)
}

fn pairing_request(method: u8, id: Option<&str>) -> Vec<u8> {
    let mut data = Vec::new();
    let mut tlv = Tlv8Writer::new(&mut data);
    tlv.push_u8(STATE, 1);
    tlv.push_u8(0, method);
    if let Some(id) = id {
        tlv.push_str(IDENTIFIER, id);
    }
    data
}

fn acknowledgement(bytes: &[u8]) -> Result<Tlv8Map, Error> {
    let reply = Tlv8Map::parse(bytes).or(Err(Error::InvalidResponse))?;
    if reply.get(STATE) != Some(&[2]) || reply.get(ERROR).is_some() {
        return Err(Error::Rejected);
    }
    Ok(reply)
}
