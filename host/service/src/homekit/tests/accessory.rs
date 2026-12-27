//! Disposable HAP/IP accessory. No mDNS advertisement, no fixture hook
//! into the controller, and no session until both sides verify signatures.

use std::{net::Ipv4Addr, sync::Arc};

use hap_crypto::{
    ControllerKeypair, EphemeralKeypair, HapPairSetupSrpServer, SessionKeys,
    aead::{chacha20poly1305_open, chacha20poly1305_seal},
    verify_ed25519,
};
use hap_tlv8::{Tlv8Map, Tlv8Writer};
use hap_transport::record_test_support::{NonceCounter, decrypt_frame, encrypt_frame};
use hkdf::Hkdf;
use serde_json::Value;
use sha2::Sha512;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Mutex,
    task::JoinHandle,
};

use super::{Connection, PIN};

pub struct Accessory {
    pub connection: Connection,
    pub state: Arc<Mutex<State>>,
    task: JoinHandle<()>,
}

#[derive(Default)]
pub struct State {
    pub controller: Option<(Vec<u8>, [u8; 32])>,
    pub replacement: bool,
    pub shared: bool,
    pub fault: Fault,
    pub database: Value,
    pub unexpected: Vec<String>,
}

#[derive(Default, PartialEq, Eq)]
pub enum Fault {
    #[default]
    None,
    Offline,
    LoseSetup,
    LoseRemoval,
    Tamper,
    RefuseList,
    Busy,
    MalformedVerify,
}

impl Accessory {
    pub async fn new(database: Value) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let connection = Connection(std::net::SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
        let state = Arc::new(Mutex::new(State {
            database,
            ..State::default()
        }));
        let peer = state.clone();
        let task = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                peer.lock().await.serve(socket).await;
            }
        });
        Self {
            connection,
            state,
            task,
        }
    }

    pub fn assert_read_only(&self) {
        assert!(!self.task.is_finished());
        assert_eq!(
            self.state.try_lock().unwrap().unexpected,
            Vec::<String>::new()
        );
    }
}

impl Drop for Accessory {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn tlv(items: &[(u8, &[u8])]) -> Vec<u8> {
    let mut result = Vec::new();
    let mut writer = Tlv8Writer::new(&mut result);
    for (tag, value) in items {
        writer.push(*tag, value);
    }
    result
}

fn derive(secret: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let mut key = [0; 32];
    Hkdf::<Sha512>::new(Some(salt), secret)
        .expand(info, &mut key)
        .unwrap();
    key
}

fn field(map: &Tlv8Map, tag: u8) -> &[u8] {
    map.get(tag).unwrap()
}

fn response(body: &[u8]) -> Vec<u8> {
    let mut reply = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/pairing+tlv8\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    reply.extend_from_slice(body);
    reply
}

async fn send(socket: &mut TcpStream, items: &[(u8, &[u8])]) {
    socket.write_all(&response(&tlv(items))).await.unwrap();
}

fn request(bytes: &[u8]) -> Option<(String, Tlv8Map)> {
    let mut headers = [httparse::EMPTY_HEADER; 16];
    let mut request = httparse::Request::new(&mut headers);
    let httparse::Status::Complete(offset) = request.parse(bytes).unwrap() else {
        return None;
    };
    let length = request
        .headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("content-length"))
        .unwrap();
    let size = std::str::from_utf8(length.value)
        .unwrap()
        .parse::<usize>()
        .unwrap();
    let body = bytes.get(offset..offset + size)?;
    let path = format!("{} {}", request.method.unwrap(), request.path.unwrap());
    Some((path, Tlv8Map::parse(body).unwrap()))
}

async fn receive(socket: &mut TcpStream) -> Option<(String, Tlv8Map)> {
    let mut bytes = Vec::new();
    while socket.read_buf(&mut bytes).await.unwrap() != 0 {
        if let Some(message) = request(&bytes) {
            return Some(message);
        }
    }
    None
}

impl State {
    async fn serve(&mut self, mut socket: TcpStream) {
        if self.fault == Fault::Offline {
            return;
        }
        let (path, msg) = receive(&mut socket).await.unwrap();
        assert_eq!(field(&msg, 6), [1]);
        let seed = if self.replacement { [33; 32] } else { [22; 32] };
        let peer = ControllerKeypair::from_seed("AB:CD:EF:01:23:45".into(), seed);
        match path.as_str() {
            "POST /pair-setup" => self.setup(&mut socket, &peer).await,
            "POST /pair-verify" => {
                if let Some(keys) = self.verify(&mut socket, &peer, &msg).await {
                    self.secure(&mut socket, keys).await;
                }
            }
            _ => self.unexpected.push(path),
        }
    }

    async fn setup(&mut self, socket: &mut TcpStream, peer: &ControllerKeypair) {
        if self.controller.is_some() {
            send(socket, &[(6, &[2]), (7, &[6])]).await;
            return;
        }
        let (server, salt) = HapPairSetupSrpServer::new(PIN).unwrap();
        send(socket, &[(6, &[2]), (2, &salt), (3, &server.b_pub_bytes())]).await;
        let (_, m3) = receive(socket).await.unwrap();
        let a = field(&m3, 3);
        let Ok(proof) = server.verify_m1_prove_m2(a, field(&m3, 4)) else {
            send(socket, &[(6, &[4]), (7, &[2])]).await;
            return;
        };
        send(socket, &[(6, &[4]), (4, &proof)]).await;
        let (_, m5) = receive(socket).await.unwrap();
        let secret = server.session_key(a).unwrap();
        let key = derive(
            &secret,
            b"Pair-Setup-Encrypt-Salt",
            b"Pair-Setup-Encrypt-Info",
        );
        let clear = chacha20poly1305_open(&key, b"\0\0\0\0PS-Msg05", b"", field(&m5, 5)).unwrap();
        let record = Tlv8Map::parse(&clear).unwrap();
        let id = field(&record, 1);
        let public: [u8; 32] = field(&record, 3).try_into().unwrap();
        let prefix = derive(
            &secret,
            b"Pair-Setup-Controller-Sign-Salt",
            b"Pair-Setup-Controller-Sign-Info",
        );
        let signed = [prefix.as_slice(), id, &public].concat();
        verify_ed25519(&public, &signed, field(&record, 10).try_into().unwrap()).unwrap();
        self.controller = Some((id.to_vec(), public));
        if self.fault == Fault::LoseSetup {
            return;
        }
        let prefix = derive(
            &secret,
            b"Pair-Setup-Accessory-Sign-Salt",
            b"Pair-Setup-Accessory-Sign-Info",
        );
        let signed = [prefix.as_slice(), peer.id.as_bytes(), &peer.ltpk()].concat();
        let reply = tlv(&[
            (1, peer.id.as_bytes()),
            (3, &peer.ltpk()),
            (10, &peer.sign(&signed)),
        ]);
        let encrypted = chacha20poly1305_seal(&key, b"\0\0\0\0PS-Msg06", b"", &reply).unwrap();
        send(socket, &[(6, &[6]), (5, &encrypted)]).await;
    }

    async fn verify(
        &self,
        socket: &mut TcpStream,
        peer: &ControllerKeypair,
        msg: &Tlv8Map,
    ) -> Option<SessionKeys> {
        if self.fault == Fault::Busy {
            send(socket, &[(6, &[2]), (7, &[7])]).await;
            return None;
        }
        if self.fault == Fault::MalformedVerify {
            socket.write_all(&response(&[6, 1])).await.unwrap();
            return None;
        }
        let client = field(msg, 3);
        let ephemeral = EphemeralKeypair::generate();
        let public = ephemeral.public();
        let shared = ephemeral.diffie_hellman(client.try_into().unwrap());
        let key = derive(
            &shared,
            b"Pair-Verify-Encrypt-Salt",
            b"Pair-Verify-Encrypt-Info",
        );
        let signed = [public.as_slice(), peer.id.as_bytes(), client].concat();
        let clear = tlv(&[(1, peer.id.as_bytes()), (10, &peer.sign(&signed))]);
        let encrypted = chacha20poly1305_seal(&key, b"\0\0\0\0PV-Msg02", b"", &clear).unwrap();
        send(socket, &[(6, &[2]), (3, &public), (5, &encrypted)]).await;
        let (_, m3) = receive(socket).await?;
        let clear = chacha20poly1305_open(&key, b"\0\0\0\0PV-Msg03", b"", field(&m3, 5)).unwrap();
        let record = Tlv8Map::parse(&clear).unwrap();
        let Some((id, ltpk)) = &self.controller else {
            send(socket, &[(6, &[4]), (7, &[2])]).await;
            return None;
        };
        assert_eq!(field(&record, 1), id);
        let signed = [client, id, &public].concat();
        verify_ed25519(ltpk, &signed, field(&record, 10).try_into().unwrap()).unwrap();
        send(socket, &[(6, &[4])]).await;
        Some(SessionKeys {
            read_key: derive(&shared, b"Control-Salt", b"Control-Read-Encryption-Key"),
            write_key: derive(&shared, b"Control-Salt", b"Control-Write-Encryption-Key"),
        })
    }

    async fn secure(&mut self, socket: &mut TcpStream, keys: SessionKeys) {
        let mut read = NonceCounter::new();
        let mut write = NonceCounter::new();
        loop {
            let Ok(n) = socket.read_u16_le().await else {
                return;
            };
            let mut frame = n.to_le_bytes().to_vec();
            frame.resize(18 + usize::from(n), 0);
            socket.read_exact(&mut frame[2..]).await.unwrap();
            let bytes = decrypt_frame(&keys.write_key, &mut read, &frame)
                .unwrap()
                .unwrap();
            let (path, message) = request(&bytes).unwrap();
            let reading = path == "GET /accessories";
            let Some(reply) = self.answer(path, message) else {
                return;
            };
            if self.fault == Fault::Tamper {
                let mut encrypted = encrypt_frame(&keys.read_key, &mut write, &reply).unwrap();
                encrypted[5] ^= 1;
                socket.write_all(&encrypted).await.unwrap();
                return;
            }
            for part in reply.chunks(256) {
                let encrypted = encrypt_frame(&keys.read_key, &mut write, part).unwrap();
                socket.write_all(&encrypted).await.unwrap();
            }
            if reading || self.controller.is_none() {
                return;
            }
        }
    }

    fn answer(&mut self, path: String, message: Tlv8Map) -> Option<Vec<u8>> {
        match path.as_str() {
            "GET /accessories" => {
                let data = self.database.to_string();
                Some(format!("HTTP/1.1 200 OK\r\nContent-Type: application/hap+json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{data}\r\n0\r\n\r\n",data.len()).into_bytes())
            }
            "POST /pairings" if field(&message, 0) == [5] => {
                if self.fault == Fault::RefuseList {
                    return Some(response(&tlv(&[(6, &[2]), (7, &[2])])));
                }
                let (id, key) = self.controller.as_ref().unwrap();
                let mut body = tlv(&[(6, &[2]), (1, id), (3, key), (11, &[1])]);
                if self.shared {
                    body.extend(tlv(&[
                        (255, &[]),
                        (1, b"other"),
                        (3, &[55; 32]),
                        (11, &[0]),
                    ]));
                }
                Some(response(&body))
            }
            "POST /pairings" if field(&message, 0) == [4] => {
                assert_eq!(field(&message, 1), self.controller.as_ref().unwrap().0);
                self.controller = None;
                (self.fault != Fault::LoseRemoval).then(|| response(&tlv(&[(6, &[2])])))
            }
            _ => {
                self.unexpected.push(path);
                None
            }
        }
    }
}
