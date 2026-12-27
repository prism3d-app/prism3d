//! ESPHome's Noise envelope. `snow` owns the entire handshake and both
//! transport ciphers. `esphome-client` owns message IDs and protobufs.
//! Keep framing here to bound reads, reject bad frames and never trace bodies.

use std::io;

use esphome_client::types::EspHomeMessage;
use snow::{Builder, TransportState};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

// Much larger than a sensor description or state, but not an image stream.
const MAX_FRAME: usize = 8192;
const PREAMBLE: u8 = 1;
const HEADER: usize = 3;
const SUITE: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
// ESPHome binds the length and contents of the empty client hello.
const PROLOGUE: &[u8] = b"NoiseAPIInit\0\0";

#[derive(Debug, thiserror::Error)]
pub(super) enum Error {
    #[error("native API socket closed")]
    Socket(#[from] io::Error),
    #[error("native API authentication failed")]
    Noise(#[from] snow::Error),
    #[error("invalid native API frame")]
    Frame,
}

pub(super) struct Wire {
    socket: TcpStream,
    noise: TransportState,
    pending: Vec<u8>,
}

impl Wire {
    pub(super) async fn open(mut socket: TcpStream, key: &[u8; 32]) -> Result<Self, Error> {
        let mut handshake = Builder::new(SUITE.parse()?)
            .prologue(PROLOGUE)?
            .psk(0, key)?
            .build_initiator()?;
        write_frame(&mut socket, &[]).await?;
        let mut request = [0; 128];
        let size = handshake.write_message(&[], &mut request[1..])?;
        write_frame(&mut socket, &request[..=size]).await?;

        // The plaintext server hello is not identity. Verify DeviceInfo
        // inside the authenticated session before listing any entities.
        let mut pending = Vec::new();
        if read_frame(&mut socket, &mut pending).await?.first() != Some(&PREAMBLE) {
            return Err(Error::Frame);
        }
        let response = read_frame(&mut socket, &mut pending).await?;
        let message = response.strip_prefix(&[0]).ok_or(Error::Frame)?;
        handshake.read_message(message, &mut [])?;
        Ok(Self {
            socket,
            noise: handshake.into_transport_mode()?,
            pending,
        })
    }

    pub(super) async fn send(&mut self, message: impl Into<EspHomeMessage>) -> Result<(), Error> {
        let plain = Vec::<u8>::from(message.into());
        let mut encrypted = vec![0; plain.len() + 16]; // ChaChaPoly tag
        let written = self.noise.write_message(&plain, &mut encrypted)?;
        write_frame(&mut self.socket, &encrypted[..written]).await
    }

    pub(super) async fn receive(&mut self) -> Result<EspHomeMessage, Error> {
        let encrypted = read_frame(&mut self.socket, &mut self.pending).await?;
        let mut plain = vec![0; encrypted.len()];
        let size = self.noise.read_message(&encrypted, &mut plain)?;
        plain.truncate(size);
        // The generated decoder dispatches by type but skips the inner length.
        let [_, _, hi, lo, payload @ ..] = plain.as_slice() else {
            return Err(Error::Frame);
        };
        if usize::from(u16::from_be_bytes([*hi, *lo])) != payload.len() {
            return Err(Error::Frame);
        }
        EspHomeMessage::try_from(plain).or(Err(Error::Frame))
    }
}

async fn write_frame(socket: &mut TcpStream, body: &[u8]) -> Result<(), Error> {
    let [hi, lo] = u16::try_from(body.len())
        .or(Err(Error::Frame))?
        .to_be_bytes();
    socket.write_all(&[PREAMBLE, hi, lo]).await?;
    socket.write_all(body).await?;
    Ok(())
}

// A keepalive may interrupt a read anywhere. Retain partial header and body
// bytes across cancellation; never advance the cipher on a partial frame.
async fn read_frame(socket: &mut TcpStream, pending: &mut Vec<u8>) -> Result<Vec<u8>, Error> {
    loop {
        let required = if let [marker, hi, lo, ..] = pending.as_slice() {
            let length = usize::from(u16::from_be_bytes([*hi, *lo]));
            if *marker != PREAMBLE || length > MAX_FRAME {
                return Err(Error::Frame);
            }
            HEADER + length
        } else {
            HEADER
        };
        if pending.len() == required {
            let body = pending.split_off(HEADER);
            pending.clear();
            return Ok(body);
        }
        let remaining = u64::try_from(required - pending.len()).expect("bounded by MAX_FRAME");
        if socket.take(remaining).read_buf(pending).await? == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
    }
}
