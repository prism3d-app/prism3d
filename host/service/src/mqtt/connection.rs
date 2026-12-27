//! Subscriber-only transport. No retained command, last will, publish API,
//! persistent session or queued packet can be replayed on a new connection.

use std::{fmt, time::Duration};

use rumqttc::{
    AsyncClient, Event, EventLoop, MqttOptions, NetworkOptions, Outgoing, Packet, QoS,
    SubscribeFilter, SubscribeReasonCode, TlsConfiguration, Transport,
};
use rustls::{ClientConfig, RootCertStore, pki_types::CertificateDer};
use tokio::time::Instant;
use uuid::Uuid;

use super::{Arc, Clock, DeviceError, Ipv4Addr, Live, Registration, timeout, watch};

const PORT: u16 = 8883;
// Fit a 4 KiB report plus topic, or a complete 33-filter subscription.
const PACKET_BYTES: usize = 8192;
const HANDSHAKE: Duration = Duration::from_secs(10);
const KEEP_ALIVE: Duration = Duration::from_secs(15);
// Never spin on authentication errors or an unavailable LAN.
const RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(60);

/// Host-only broker credentials and trust. Never put this in a binding.
pub struct Connection {
    pub(super) address: Ipv4Addr,
    port: u16,
    tls: Arc<ClientConfig>,
    username: String,
    password: String,
    #[cfg(test)]
    pub(super) staged: Option<Arc<tokio::sync::Semaphore>>,
}

impl fmt::Debug for Connection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Connection").finish_non_exhaustive()
    }
}

impl Connection {
    /// Pin a private IPv4 destination and trust only the supplied DER CA.
    /// The broker's TLS certificate must also identify that exact IP.
    ///
    /// # Errors
    /// Refuses unsafe addresses, missing or invalid credentials and trust roots.
    pub fn new(
        address: Ipv4Addr,
        ca_der: Vec<u8>,
        username: String,
        password: String,
    ) -> Result<Self, DeviceError> {
        if !address.is_private() || matches!(address.octets()[3], 0 | 255) {
            return Err(DeviceError::Forbidden);
        }
        // Bound the CONNECT packet independently of the broker's packet limit.
        for field in [&username, &password] {
            if field.trim().is_empty() || field.len() > 1024 || field.chars().any(char::is_control)
            {
                return Err(DeviceError::Forbidden);
            }
        }
        let mut roots = RootCertStore::empty();
        roots
            .add(CertificateDer::from(ca_der))
            .or(Err(DeviceError::Unsupported))?;
        #[expect(
            deprecated,
            reason = "use the workspace ring provider explicitly, including when tests also link AWS-LC"
        )]
        let provider = rustls::crypto::ring::default_provider();
        let tls = ClientConfig::builder_with_provider(provider.into())
            .with_safe_default_protocol_versions()
            .or(Err(DeviceError::Unsupported))?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(Self {
            address,
            port: PORT,
            tls: Arc::new(tls),
            username,
            password,
            #[cfg(test)]
            staged: None,
        })
    }

    #[cfg(test)]
    pub(super) fn loopback(mut self, port: u16) -> Self {
        self.address = Ipv4Addr::LOCALHOST;
        self.port = port;
        self
    }

    fn subscriber(&self) -> (AsyncClient, EventLoop) {
        let mut options = MqttOptions::new(
            format!("prism3d-{}", Uuid::new_v4()),
            self.address.to_string(),
            self.port,
        );
        options
            .set_transport(Transport::tls_with_config(TlsConfiguration::Rustls(
                self.tls.clone(),
            )))
            .set_credentials(&self.username, &self.password)
            .set_clean_session(true)
            .set_keep_alive(KEEP_ALIVE)
            .set_manual_acks(true)
            .set_max_packet_size(PACKET_BYTES, PACKET_BYTES);
        // One outgoing request: the complete list of exact filters.
        let (client, mut events) = AsyncClient::new(options, 1);
        let mut network = NetworkOptions::new();
        network.set_connection_timeout(HANDSHAKE.as_secs());
        events.set_network_options(network);
        (client, events)
    }

    pub(super) async fn run(
        self,
        registration: Arc<Registration>,
        updates: watch::Sender<Live>,
        clock: Arc<Clock>,
    ) {
        let mut retry = Duration::ZERO;
        loop {
            let (client, mut events) = self.subscriber();
            let mut pending = updates.borrow().staging(&registration);
            let attempt = subscribe(
                &client,
                &mut events,
                &registration,
                &mut pending,
                &clock,
                #[cfg(test)]
                self.staged.as_deref(),
            );
            let uptime = if let Ok(Ok(())) = timeout(HANDSHAKE, attempt).await {
                let started = Instant::now();
                pending.connected = true;
                updates.send_replace(pending);
                receive(&mut events, &registration, &updates, &clock).await;
                started.elapsed()
            } else {
                Duration::ZERO
            };
            drop((events, client));
            updates.send_modify(|live| live.disconnected(clock.read().now));
            retry = backoff(retry, uptime);
            tokio::time::sleep(retry).await;
        }
    }
}

// A broker can close immediately after every SUBACK. Only a stable
// session earns the shortest retry delay again.
fn backoff(previous: Duration, uptime: Duration) -> Duration {
    if uptime >= KEEP_ALIVE {
        RETRY
    } else {
        (previous * 2).clamp(RETRY, MAX_RETRY)
    }
}

#[test]
fn accepting_a_subscription_does_not_reset_backoff_after_repeated_short_sessions() {
    let mut delay = Duration::ZERO;
    for seconds in [1, 2, 4, 8, 16, 32, 60, 60] {
        delay = backoff(delay, Duration::from_millis(250));
        assert_eq!(delay, Duration::from_secs(seconds));
    }
    assert_eq!(
        backoff(delay, Duration::from_secs(15)),
        Duration::from_secs(1)
    );
}

// Brokers may deliver any number of matching messages before SUBACK.
// Fold them into bounded private slots, never a queue of raw packets.
async fn subscribe(
    client: &AsyncClient,
    events: &mut EventLoop,
    registration: &Registration,
    pending: &mut Live,
    clock: &Clock,
    #[cfg(test)] staged: Option<&tokio::sync::Semaphore>,
) -> Result<(), DeviceError> {
    let Event::Incoming(Packet::ConnAck(ack)) = poll(events).await? else {
        return Err(DeviceError::Unavailable);
    };
    if ack.session_present {
        return Err(DeviceError::Forbidden);
    }
    let topics = std::iter::once(&registration.availability).chain(registration.channels.keys());
    let filters = topics.map(|topic| SubscribeFilter::new(topic.clone(), QoS::AtMostOnce));
    client
        .try_subscribe_many(filters)
        .or(Err(DeviceError::Unavailable))?;
    let Event::Outgoing(Outgoing::Subscribe(id)) = poll(events).await? else {
        return Err(DeviceError::Forbidden);
    };
    let count = registration.channels.len() + 1;
    loop {
        match poll(events).await? {
            Event::Incoming(Packet::Publish(report)) => {
                pending.receive(registration, &report, clock.read());
                #[cfg(test)]
                if let Some(staged) = staged {
                    staged.add_permits(1);
                }
            }
            Event::Incoming(Packet::SubAck(reply))
                if reply.pkid == id
                    && reply.return_codes.len() == count
                    && reply
                        .return_codes
                        .iter()
                        .all(|&code| code == SubscribeReasonCode::Success(QoS::AtMostOnce)) =>
            {
                return Ok(());
            }
            _ => return Err(DeviceError::Forbidden),
        }
    }
}

async fn poll(events: &mut EventLoop) -> Result<Event, DeviceError> {
    // Raw protocol errors can include broker data. Do not expose them.
    events.poll().await.or(Err(DeviceError::Unavailable))
}

async fn receive(
    events: &mut EventLoop,
    registration: &Registration,
    updates: &watch::Sender<Live>,
    clock: &Clock,
) {
    // The event loop emits keep-alive traffic on idle connections. Bound
    // the wait even when a peer leaves a partial frame on the socket.
    while let Ok(Ok(event)) = timeout(KEEP_ALIVE * 2, poll(events)).await {
        match event {
            Event::Incoming(Packet::Publish(report)) => {
                updates.send_modify(|live| live.receive(registration, &report, clock.read()));
            }
            Event::Incoming(Packet::PingResp) | Event::Outgoing(Outgoing::PingReq) => {}
            _ => break,
        }
    }
}
