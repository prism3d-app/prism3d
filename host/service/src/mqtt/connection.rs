//! Subscriber-only transport. No retained command, last will, publish API,
//! persistent session or queued packet can be replayed on a new connection.

use std::{fmt, time::Duration};

use rumqttc::{
    AsyncClient, Event, EventLoop, MqttOptions, NetworkOptions, Outgoing, Packet, Publish, QoS,
    SubscribeFilter, SubscribeReasonCode, TlsConfiguration, Transport,
};
use rustls::{ClientConfig, RootCertStore, pki_types::CertificateDer};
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
        clock: Clock,
    ) {
        let mut retry = RETRY;
        loop {
            let (client, mut events) = self.subscriber();
            let attempt = subscribe(&client, &mut events, &registration);
            if let Ok(Ok(early)) = timeout(HANDSHAKE, attempt).await {
                retry = RETRY;
                updates.send_modify(|live| live.connect(&registration, early, clock()));
                receive(&mut events, &registration, &updates, &clock).await;
            }
            drop((events, client));
            updates.send_modify(|live| live.disconnected(clock()));
            tokio::time::sleep(retry).await;
            retry = (retry * 2).min(MAX_RETRY);
        }
    }
}

// Brokers may deliver matching retained messages before SUBACK. Stage at
// most one packet per requested filter in aggregate; never expose a partial
// subscription when an ACL refuses any of the requested topics.
async fn subscribe(
    client: &AsyncClient,
    events: &mut EventLoop,
    registration: &Registration,
) -> Result<Vec<Publish>, DeviceError> {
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
    let mut early = Vec::new();
    loop {
        match poll(events).await? {
            Event::Incoming(Packet::Publish(report)) if early.len() < count => early.push(report),
            Event::Incoming(Packet::SubAck(reply))
                if reply.pkid == id
                    && reply.return_codes.len() == count
                    && reply
                        .return_codes
                        .iter()
                        .all(|&code| code == SubscribeReasonCode::Success(QoS::AtMostOnce)) =>
            {
                return Ok(early);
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
                updates.send_modify(|live| live.receive(registration, &report, clock()));
            }
            Event::Incoming(Packet::PingResp) | Event::Outgoing(Outgoing::PingReq) => {}
            _ => break,
        }
    }
}
