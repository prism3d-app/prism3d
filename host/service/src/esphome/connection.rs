//! One encrypted session per configured device. Reconnect always starts
//! with a new authenticated inventory, never the previous key routing table.

use std::{fmt, net::SocketAddrV4, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use esphome_client::{
    API_VERSION,
    types::{
        DeviceInfoRequest, EspHomeMessage as Message, HelloRequest, ListEntitiesRequest,
        PingRequest, PingResponse, SubscribeStatesRequest,
    },
};
use sha2::{Digest, Sha256};
use tokio::{
    net::TcpStream,
    time::{Instant, sleep, timeout},
};

use super::{
    Arc, Clock, DeviceError, Live, Registration, Sensor, registration::Inventory, watch, wire::Wire,
};

// One LAN round trip budget for the entire handshake and inventory.
const SETUP: Duration = Duration::from_secs(10);
// Bound all inventory messages, not just the ones we select.
const MAX_ENTITIES: usize = 256;
// A silent device gets one full ping interval to answer.
const PING: Duration = Duration::from_secs(15);
const WRITE: Duration = Duration::from_secs(3);
const RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(60);

/// Host-private native API settings. There is no plaintext mode.
pub struct Connection {
    pub(super) address: SocketAddrV4,
    pub(super) mac: [u8; 6],
    key: [u8; 32],
}

impl fmt::Debug for Connection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Connection").finish_non_exhaustive()
    }
}

impl Connection {
    /// Pin the private device address and independently verified unicast
    /// MAC. Use the node's own base64 `api.encryption.key`.
    ///
    /// # Errors
    /// Refuses unsafe destinations, invalid MACs and missing or invalid keys.
    pub fn new(ip: std::net::Ipv4Addr, mac: [u8; 6], key: &str) -> Result<Self, DeviceError> {
        let private_host = ip.is_private() && !matches!(ip.octets()[3], 0 | 255);
        let unicast = mac != [0; 6] && mac[0] & 1 == 0;
        if !private_host || !unicast || key.len() != 44 {
            return Err(DeviceError::Forbidden);
        }
        let key: [u8; 32] = STANDARD
            .decode(key)
            .or(Err(DeviceError::Forbidden))?
            .try_into()
            .or(Err(DeviceError::Forbidden))?;
        // All zeroes are reserved for unprovisioned nodes.
        if key == [0; 32] {
            return Err(DeviceError::Forbidden);
        }
        Ok(Self {
            address: SocketAddrV4::new(ip, 6053),
            mac,
            key,
        })
    }

    /// Probe an Admin's draft without changing the running connection.
    ///
    /// # Errors
    /// Refuses failed authentication, incompatible nodes and ambiguous listings.
    pub async fn probe(&self) -> Result<Vec<Sensor>, DeviceError> {
        let (_, sensors) = self.inventory().await?;
        Ok(sensors)
    }

    async fn inventory(&self) -> Result<(Wire, Vec<Sensor>), DeviceError> {
        timeout(SETUP, async {
            let socket = TcpStream::connect(self.address)
                .await
                .or(Err(DeviceError::Unavailable))?;
            let mut wire = Wire::open(socket, &self.key)
                .await
                .or(Err(DeviceError::Unavailable))?;
            let node = self.identify(&mut wire).await?;
            let sensors = list(&mut wire, node).await?;
            Ok((wire, sensors))
        })
        .await
        .or(Err(DeviceError::Unavailable))?
    }

    async fn identify(&self, wire: &mut Wire) -> Result<Sha256, DeviceError> {
        wire.send(HelloRequest {
            client_info: "Prism3D".into(),
            api_version_major: API_VERSION.0,
            api_version_minor: API_VERSION.1,
        })
        .await
        .or(Err(DeviceError::Unavailable))?;
        let Message::HelloResponse(hello) = next(wire).await? else {
            return Err(DeviceError::Unsupported);
        };
        // Password authentication was removed in 1.14. These sensor
        // messages are unchanged through 1.19.
        if hello.api_version_major != 1 || !(14..=19).contains(&hello.api_version_minor) {
            return Err(DeviceError::Unsupported);
        }
        wire.send(DeviceInfoRequest {})
            .await
            .or(Err(DeviceError::Unavailable))?;
        let Message::DeviceInfoResponse(info) = next(wire).await? else {
            return Err(DeviceError::Unavailable);
        };
        let [a, b, c, d, e, f] = self.mac;
        let expected = format!("{a:02X}:{b:02X}:{c:02X}:{d:02X}:{e:02X}:{f:02X}");
        if !info.mac_address.eq_ignore_ascii_case(&expected)
            || info.name != hello.name
            || info.name.trim().is_empty()
            || info.name.contains('\0')
            || info.model.contains('\0')
        {
            return Err(DeviceError::SourceChanged);
        }
        Ok(Sha256::new()
            .chain_update(self.mac)
            .chain_update(info.name)
            .chain_update([0])
            .chain_update(info.model)
            .chain_update([0]))
    }

    async fn subscribe(&self, registration: &Registration) -> Result<Wire, DeviceError> {
        let (mut wire, current) = self.inventory().await?;
        registration.verify(&current)?;
        send(&mut wire, SubscribeStatesRequest {}).await?;
        Ok(wire)
    }

    pub(super) async fn run(
        self,
        registration: Arc<Registration>,
        updates: watch::Sender<Live>,
        clock: Arc<Clock>,
    ) {
        let mut retry = Duration::ZERO;
        loop {
            let (error, uptime) = match self.subscribe(&registration).await {
                Ok(wire) => {
                    let started = Instant::now();
                    updates.send_modify(Live::connected);
                    let error = receive(wire, &registration, &updates, &clock).await;
                    (error, started.elapsed())
                }
                Err(error) => (error, Duration::ZERO),
            };
            updates.send_modify(|live| live.offline(error, clock.read().now));
            // Never silently unquarantine a changed or ambiguous device.
            if matches!(error, DeviceError::SourceChanged | DeviceError::Ambiguous) {
                return;
            }
            retry = if uptime >= PING {
                RETRY
            } else {
                (retry * 2).clamp(RETRY, MAX_RETRY)
            };
            sleep(retry).await;
        }
    }
}

async fn send(wire: &mut Wire, message: impl Into<Message>) -> Result<(), DeviceError> {
    timeout(WRITE, wire.send(message))
        .await
        .or(Err(DeviceError::Unavailable))?
        .or(Err(DeviceError::Unavailable))
}

async fn next(wire: &mut Wire) -> Result<Message, DeviceError> {
    loop {
        match wire.receive().await.or(Err(DeviceError::Unavailable))? {
            Message::PingRequest(_) => send(wire, PingResponse {}).await?,
            // A node using homeassistant time can request it even before
            // HelloResponse. A read-only subscription must not set its clock.
            Message::GetTimeRequest(_) => {}
            Message::DisconnectRequest(_) => return Err(DeviceError::Unavailable),
            message => return Ok(message),
        }
    }
}

async fn list(wire: &mut Wire, node: Sha256) -> Result<Vec<Sensor>, DeviceError> {
    send(wire, ListEntitiesRequest {}).await?;
    let mut inventory = Inventory::default();
    for _ in 0..=MAX_ENTITIES {
        match next(wire).await? {
            Message::ListEntitiesDoneResponse(_) => return Ok(inventory.sensors),
            Message::ListEntitiesSensorResponse(entity) if entity.device_id == 0 => {
                inventory.add(&node, entity)?;
            }
            Message::SensorStateResponse(_) => return Err(DeviceError::Ambiguous),
            _ => {}
        }
    }
    Err(DeviceError::Unsupported)
}

async fn receive(
    mut wire: Wire,
    registration: &Registration,
    updates: &watch::Sender<Live>,
    clock: &Clock,
) -> DeviceError {
    let mut ping = Instant::now() + PING;
    let mut awaiting = false;
    loop {
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(ping) => {
                if awaiting || send(&mut wire, PingRequest {}).await.is_err() {
                    return DeviceError::Unavailable;
                }
                awaiting = true;
                ping = Instant::now() + PING;
            }
            message = wire.receive() => match message {
                Ok(Message::PingRequest(_)) => {
                    if send(&mut wire, PingResponse {}).await.is_err() {
                        return DeviceError::Unavailable;
                    }
                }
                Ok(Message::PingResponse(_)) => awaiting = false,
                Ok(Message::SensorStateResponse(state)) if state.device_id == 0 => {
                    if let Some(route) = registration.routes.get(&state.key) {
                        updates.send_modify(|live| live.report(route, state, clock.read()));
                    }
                }
                Ok(Message::ListEntitiesSensorResponse(_) | Message::DeviceInfoResponse(_)) => {
                    return DeviceError::SourceChanged;
                }
                Ok(Message::DisconnectRequest(_)) | Err(_) => return DeviceError::Unavailable,
                Ok(_) => {}
            }
        }
    }
}
