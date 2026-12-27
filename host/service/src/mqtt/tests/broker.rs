//! The test drives each MQTT exchange. Dropping a session cuts only that connection.

use std::io::ErrorKind;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use bytes::BytesMut;
use futures_util::FutureExt;
use rumqttc::{
    ConnAck, ConnectReturnCode, Login, Packet, Protocol, Publish, QoS, SubAck, SubscribeReasonCode,
};
use rustls::{ServerConfig, pki_types::PrivateKeyDer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_rustls::{TlsAcceptor, server::TlsStream};

// Bound stalled exchanges, not the time a test takes between packets.
const WAIT: Duration = Duration::from_secs(5);
const MAX_PACKET_BYTES: usize = 1024 * 1024;

pub(super) struct Broker {
    pub(super) port: u16,
    pub(super) ca_der: Vec<u8>,
    listener: TcpListener,
    tls: TlsAcceptor,
}

impl Broker {
    pub(super) async fn start() -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let key = rcgen::generate_simple_self_signed(vec![address.ip().to_string()]).unwrap();
        let cert = key.cert.der();
        #[expect(deprecated, reason = "ring lacks post-quantum exchange; loopback only")]
        let provider = rustls::crypto::ring::default_provider();
        let config = ServerConfig::builder_with_provider(provider.into())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![cert.clone()],
                PrivateKeyDer::Pkcs8(key.signing_key.serialize_der().into()),
            )
            .unwrap();
        Self {
            port: address.port(),
            ca_der: cert.to_vec(),
            listener,
            tls: TlsAcceptor::from(Arc::new(config)),
        }
    }

    pub(super) async fn accept(&self) -> Session {
        let mut session = self.accept_unacked().await;
        session.ack().await;
        session
    }

    pub(super) async fn expect_tls_rejection(&self) {
        timeout(WAIT, async {
            let (tcp, _) = self.listener.accept().await.unwrap();
            assert!(self.tls.accept(tcp).await.is_err());
        })
        .await
        .expect("client rejects an untrusted broker before MQTT login");
    }

    pub(super) async fn accept_rejecting(&self, topic: &str) -> Session {
        let mut session = self.accept_unacked().await;
        assert!(session.topics.iter().any(|path| path == topic));
        session.suback(Some(topic)).await;
        session
    }

    /// Stop after SUBSCRIBE so a test can deliver retained messages before SUBACK.
    pub(super) async fn accept_unacked(&self) -> Session {
        timeout(WAIT, async {
            let (tcp, _) = self.listener.accept().await.unwrap();
            tcp.set_nodelay(true).unwrap();
            let mut wire = Wire {
                tls: self.tls.accept(tcp).await.unwrap(),
                pending: BytesMut::new(),
            };
            let Some(Packet::Connect(connect)) = wire.read().await else {
                panic!("expected MQTT CONNECT after TLS");
            };
            assert_eq!(connect.protocol, Protocol::V4);
            assert!(connect.clean_session);
            assert!(connect.last_will.is_none(), "read-only client set a will");
            let ack = ConnAck::new(ConnectReturnCode::Success, false);
            wire.send(Packet::ConnAck(ack)).await;
            let Some(Packet::Subscribe(request)) = wire.read().await else {
                panic!("expected MQTT SUBSCRIBE after CONNACK");
            };
            assert!(
                request
                    .filters
                    .iter()
                    .all(|filter| filter.qos == QoS::AtMostOnce)
            );
            Session {
                login: connect.login,
                topics: request.filters.into_iter().map(|f| f.path).collect(),
                pkid: request.pkid,
                wire,
            }
        })
        .await
        .expect("client completes the MQTT handshake")
    }
}

pub(super) struct Session {
    pub(super) login: Option<Login>,
    pub(super) topics: Vec<String>,
    pkid: u16,
    wire: Wire,
}

impl Session {
    pub(super) fn assert_no_commands(&mut self) {
        while let Some(Some(packet)) = self.wire.read().now_or_never() {
            assert!(matches!(packet, Packet::PingReq));
        }
    }

    pub(super) async fn ack(&mut self) {
        self.suback(None).await;
    }

    async fn suback(&mut self, rejected: Option<&str>) {
        let codes = self
            .topics
            .iter()
            .map(|topic| {
                if Some(topic.as_str()) == rejected {
                    SubscribeReasonCode::Failure
                } else {
                    SubscribeReasonCode::Success(QoS::AtMostOnce)
                }
            })
            .collect();
        self.wire
            .send(Packet::SubAck(SubAck::new(self.pkid, codes)))
            .await;
    }

    // QoS 0 requires DUP=0; simulate duplicate delivery by publishing the same value again.
    pub(super) async fn publish(&mut self, topic: &str, payload: &[u8], retain: bool) {
        let mut publish = Publish::new(topic, QoS::AtMostOnce, payload);
        publish.retain = retain;
        self.wire.send(Packet::Publish(publish)).await;
    }

    /// After client shutdown, check every remaining packet, including buffered frames.
    pub(super) async fn assert_read_only(mut self) {
        timeout(WAIT, async {
            while let Some(packet) = self.wire.read().await {
                assert!(
                    matches!(packet, Packet::PingReq | Packet::Disconnect),
                    "read-only MQTT client sent an unexpected command after SUBSCRIBE"
                );
            }
        })
        .await
        .expect("client closes the MQTT transport on shutdown");
    }
}

struct Wire {
    tls: TlsStream<TcpStream>,
    pending: BytesMut,
}

impl Wire {
    async fn send(&mut self, packet: Packet) {
        let mut bytes = BytesMut::new();
        packet.write(&mut bytes, MAX_PACKET_BYTES).unwrap();
        timeout(WAIT, async {
            self.tls.write_all(&bytes).await.unwrap();
            self.tls.flush().await.unwrap();
        })
        .await
        .expect("client accepts the MQTT packet");
    }

    async fn read(&mut self) -> Option<Packet> {
        loop {
            match Packet::read(&mut self.pending, MAX_PACKET_BYTES) {
                Ok(packet) => return Some(packet),
                Err(rumqttc::Error::InsufficientBytes(_)) => {}
                Err(error) => panic!("invalid MQTT packet: {error}"),
            }
            match self.tls.read_buf(&mut self.pending).await {
                // Dropping the client's event loop can close TCP without TLS close_notify.
                Err(error) if error.kind() == ErrorKind::UnexpectedEof => {}
                Err(error) => panic!("reading client MQTT traffic: {error}"),
                Ok(0) => {}
                Ok(_) => continue,
            }
            assert!(self.pending.is_empty(), "truncated client MQTT packet");
            return None;
        }
    }
}
