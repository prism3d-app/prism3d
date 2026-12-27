//! Disposable TCP responder. Check the client's actual native message IDs
//! independently of its codec. No production framing or discovery helpers.

use std::{net::Ipv4Addr, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use esphome_client::types::{
    DeviceInfoResponse, EspHomeMessage, HelloResponse, ListEntitiesDoneResponse, PingRequest,
};
use snow::{Builder, TransportState};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

use super::Connection;

pub(super) const MAC: [u8; 6] = [2, 3, 4, 5, 6, 7];
pub(super) const WAIT: Duration = Duration::from_secs(8);
pub(super) const ADDRESS: Ipv4Addr = Ipv4Addr::new(192, 168, 2, 32);

pub(super) struct Node(TcpListener);

impl Node {
    pub(super) async fn start() -> Self {
        Self(TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap())
    }

    pub(super) fn connection(&self, key: u8) -> Connection {
        let mut settings = Connection::new(ADDRESS, MAC, &STANDARD.encode([key; 32])).unwrap();
        settings.address =
            std::net::SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.0.local_addr().unwrap().port());
        settings
    }

    pub(super) async fn socket(&self) -> TcpStream {
        let (stream, _) = timeout(WAIT, self.0.accept()).await.unwrap().unwrap();
        stream.set_nodelay(true).unwrap();
        stream
    }

    pub(super) async fn handshake(&self, key: u8) -> Result<Session, snow::Error> {
        let mut socket = self.socket().await;
        assert_eq!(frame(&mut socket).await, Vec::<u8>::new());
        let first = frame(&mut socket).await;
        assert_eq!(first[0], 0);
        write(&mut socket, b"\x01bench\x00020304050607\0").await;
        let mut responder = Builder::new("Noise_NNpsk0_25519_ChaChaPoly_SHA256".parse().unwrap())
            .psk(0, &[key; 32])?
            .prologue(b"NoiseAPIInit\0\0")?
            .build_responder()?;
        responder.read_message(&first[1..], &mut [])?;
        let mut reply = [0u8; 128];
        let n = responder.write_message(&[], &mut reply[1..])?;
        write(&mut socket, &reply[..=n]).await;
        let mut session = Session {
            socket,
            responder: responder.into_transport_mode()?,
        };
        let message = session.receive().await;
        assert_eq!(&message[..2], [0, 1]);
        let EspHomeMessage::HelloRequest(hello) = message.try_into().unwrap() else {
            panic!("expected native Hello");
        };
        assert_eq!((hello.api_version_major, hello.api_version_minor), (1, 16));
        Ok(session)
    }

    pub(super) async fn list(&self, key: u8) -> Session {
        let mut session = self.handshake(key).await.unwrap();
        session.hello(19).await;
        session.info("02:03:04:05:06:07").await;
        session.expect(11).await;
        session
    }

    pub(super) async fn subscribe(&self, key: u8, sensor: super::Entity) -> Session {
        let mut session = self.list(key).await;
        session.send(sensor).await;
        session.done().await;
        session.expect(20).await;
        session
    }
}

pub(super) struct Session {
    pub(super) socket: TcpStream,
    responder: TransportState,
}

impl Session {
    pub(super) async fn hello(&mut self, minor: u32) {
        self.send(HelloResponse {
            api_version_major: 1,
            api_version_minor: minor,
            name: "bench".into(),
            ..Default::default()
        })
        .await;
        if minor >= 14 {
            self.expect(9).await;
        }
    }

    pub(super) async fn info(&mut self, mac: &str) {
        self.send(DeviceInfoResponse {
            name: "bench".into(),
            mac_address: mac.into(),
            model: "simulated".into(),
            ..Default::default()
        })
        .await;
    }

    pub(super) async fn done(&mut self) {
        self.send(ListEntitiesDoneResponse {}).await;
    }

    pub(super) async fn send(&mut self, message: impl Into<EspHomeMessage>) {
        let bytes = Vec::<u8>::from(message.into());
        self.send_bytes(&bytes).await;
    }

    pub(super) async fn send_bytes(&mut self, bytes: &[u8]) {
        let mut buf = vec![0; bytes.len() + 16];
        let n = self.responder.write_message(bytes, &mut buf).unwrap();
        write(&mut self.socket, &buf[..n]).await;
    }

    async fn receive(&mut self) -> Vec<u8> {
        let ciphertext = frame(&mut self.socket).await;
        let mut plain = vec![0; ciphertext.len()];
        let n = self
            .responder
            .read_message(&ciphertext, &mut plain)
            .unwrap();
        plain.truncate(n);
        plain
    }

    pub(super) async fn expect(&mut self, id: u8) {
        assert_eq!(self.receive().await, [0, id, 0, 0]);
    }

    // A round trip orders all preceding state packets before the assertion.
    pub(super) async fn sync(&mut self) {
        self.send(PingRequest {}).await;
        self.expect(8).await;
    }

    pub(super) fn assert_quiet(&self) {
        match self.socket.try_read(&mut [0]) {
            Ok(0) => {}
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
            other => panic!("unexpected command: {other:?}"),
        }
    }

    pub(super) async fn closed(mut self) {
        assert_eq!(
            timeout(WAIT, self.socket.read(&mut [0]))
                .await
                .unwrap()
                .unwrap(),
            0
        );
    }
}

async fn write(socket: &mut TcpStream, body: &[u8]) {
    let [hi, lo] = u16::try_from(body.len()).unwrap().to_be_bytes();
    let packet = [&[1, hi, lo], body].concat();
    timeout(WAIT, socket.write_all(&packet))
        .await
        .unwrap()
        .unwrap();
}

async fn frame(socket: &mut TcpStream) -> Vec<u8> {
    timeout(WAIT, async {
        assert_eq!(socket.read_u8().await.unwrap(), 1);
        let mut bytes = vec![0; usize::from(socket.read_u16().await.unwrap())];
        socket.read_exact(&mut bytes).await.unwrap();
        bytes
    })
    .await
    .unwrap()
}
