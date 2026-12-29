//! The web command surface is deliberately closed: one status request and
//! two absolute relay commands. No addresses or credentials supplied by a reader.

use std::{fmt, net::Ipv4Addr, time::Duration};

use prism3d_contracts::host::devices_v1::{DeviceError, SwitchState};
use reqwest::{Client, RequestBuilder, StatusCode, redirect, retry};
use serde::Deserialize;

// Status 0 contains several diagnostic blocks. Bound both its decoded size
// and the time an offline plug can delay a source change.
const MAX_RESPONSE: usize = 32 * 1024;
const DEADLINE: Duration = Duration::from_secs(3);

/// A Host-owned local connection. Never return it to a domain or a browser.
pub struct Connection {
    client: Client,
    address: Ipv4Addr,
    port: u16,
    mac: String,
    password: Option<String>,
}

impl fmt::Debug for Connection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Connection").finish_non_exhaustive()
    }
}

impl Connection {
    /// Pin a single LAN device by its expected Wi-Fi MAC, not its friendly
    /// name, a DNS answer or the first response from the configured address.
    ///
    /// # Errors
    /// Refuses non-private targets, non-unicast MACs and invalid web passwords.
    pub fn new(
        address: Ipv4Addr,
        mac: &str,
        password: Option<String>,
    ) -> Result<Self, DeviceError> {
        if !address.is_private()
            || matches!(address.octets()[3], 0 | 255)
            || !valid_mac(mac)
            || password
                .as_ref()
                .is_some_and(|p| p.is_empty() || p.len() > 32 || p.contains(['\r', '\n']))
        {
            return Err(DeviceError::Unsupported);
        }
        let client = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .retry(retry::never())
            .timeout(DEADLINE)
            .build()
            .or(Err(DeviceError::Unavailable))?;
        Ok(Self {
            client,
            address,
            port: 80,
            mac: mac.to_ascii_uppercase(),
            password,
        })
    }

    pub(super) fn same_device(&self, other: &Self) -> bool {
        self.mac == other.mac && self.address == other.address
    }

    pub(super) fn has_password(&self) -> bool {
        self.password.is_some()
    }

    fn command(&self, command: &'static str) -> RequestBuilder {
        self.client
            .get(format!("http://{}:{}/cm", self.address, self.port))
            .query(&[("cmnd", command)])
            .header("Cache-Control", "no-store")
    }

    // A plug without WebPassword ignores Basic credentials. Never mistake a
    // successful anonymous status response for authenticated control.
    pub(super) async fn require_authentication(&self) -> Result<(), DeviceError> {
        let challenge = self
            .command("Status 0")
            .send()
            .await
            .or(Err(DeviceError::Unavailable))?;
        if challenge.status() != StatusCode::UNAUTHORIZED {
            return Err(DeviceError::Forbidden);
        }
        Ok(())
    }

    async fn request(&self, command: &'static str) -> Result<Vec<u8>, DeviceError> {
        let mut request = self.command(command);
        if let Some(password) = &self.password {
            request = request.basic_auth("admin", Some(password));
        }
        let mut response = request.send().await.or(Err(DeviceError::Unavailable))?;
        if response.status() != StatusCode::OK {
            return Err(DeviceError::Unavailable);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.or(Err(DeviceError::Unavailable))? {
            if chunk.len() > MAX_RESPONSE - body.len() {
                return Err(DeviceError::InvalidReading);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }

    pub(super) async fn status(&self) -> Result<Report, DeviceError> {
        let body = self.request("Status 0").await?;
        let status: Status = serde_json::from_slice(&body).or(Err(DeviceError::InvalidReading))?;
        if !self.mac.eq_ignore_ascii_case(&status.network.mac) {
            return Err(DeviceError::SourceChanged);
        }
        let relay = status.state.single()?;
        let energy = status.sensors.energy.unwrap_or_default();
        Ok(Report {
            watts: energy.power.and_then(|n| n.as_f64()),
            kwh: energy.total.and_then(|n| n.as_f64()),
            relay,
        })
    }

    pub(super) async fn switch(&self, state: SwitchState) -> bool {
        let command = match state {
            SwitchState::On => "Power1 ON",
            SwitchState::Off => "Power1 OFF",
        };
        let Ok(body) = self.request(command).await else {
            return false;
        };
        matches!(serde_json::from_slice::<State>(&body), Ok(reply) if reply.single() == Ok(Some(state)))
    }
}

fn valid_mac(mac: &str) -> bool {
    let mut octets = mac.split(':');
    let mut nonzero = false;
    for index in 0..6 {
        let Some(part) = octets
            .next()
            .filter(|s| s.len() == 2 && !s.starts_with('+'))
        else {
            return false;
        };
        let Ok(byte) = u8::from_str_radix(part, 16) else {
            return false;
        };
        if index == 0 && byte & 1 != 0 {
            return false;
        }
        nonzero |= byte != 0;
    }
    nonzero && octets.next().is_none()
}

pub(super) struct Report {
    pub watts: Option<f64>,
    pub kwh: Option<f64>,
    pub relay: Option<SwitchState>,
}

#[derive(Deserialize)]
struct Status {
    #[serde(rename = "StatusNET")]
    network: Network,
    #[serde(rename = "StatusSNS", default)]
    sensors: Sensors,
    #[serde(rename = "StatusSTS", default)]
    state: State,
}

#[derive(Deserialize)]
struct Network {
    #[serde(rename = "Mac")]
    mac: String,
}

#[derive(Default, Deserialize)]
struct Sensors {
    #[serde(rename = "ENERGY")]
    energy: Option<Energy>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Energy {
    // A missing or unusable optional counter must not discard good watts.
    // Do not interpret strings, per-phase arrays or daily subtotals as scalars.
    power: Option<serde_json::Value>,
    total: Option<serde_json::Value>,
}

#[derive(Default, Deserialize)]
struct State {
    #[serde(rename = "POWER")]
    power: Option<String>,
    #[serde(rename = "POWER1")]
    first: Option<String>,
    #[serde(flatten)]
    rest: std::collections::HashMap<String, serde::de::IgnoredAny>,
}

impl State {
    fn single(&self) -> Result<Option<SwitchState>, DeviceError> {
        if self.power.is_some() && self.first.is_some()
            || self.rest.keys().any(|key| key.starts_with("POWER"))
        {
            return Err(DeviceError::Ambiguous);
        }
        match self.power.as_deref().or(self.first.as_deref()) {
            Some("ON") => Ok(Some(SwitchState::On)),
            Some("OFF") => Ok(Some(SwitchState::Off)),
            None => Ok(None),
            Some(_) => Err(DeviceError::InvalidReading),
        }
    }
}

#[cfg(any(test, feature = "power-fixture"))]
impl Connection {
    pub(super) fn loopback(port: u16, mac: &str, password: Option<String>) -> Self {
        let valid = Self::new(Ipv4Addr::new(192, 168, 1, 10), mac, password).unwrap();
        Self {
            address: Ipv4Addr::LOCALHOST,
            port,
            ..valid
        }
    }
}
