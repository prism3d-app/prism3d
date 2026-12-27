//! One bounded HAP/IP exchange. The high-level transport buffers HTTP
//! responses without a size limit and spawns a detached reader. Use the
//! pinned library's actual record codec (exported under its test namespace)
//! so dropping a request closes the entire connection instead. This is
//! not a stable export: review the 1.3.1 pin and prefer a supported
//! bounded API when upgrading.

use hap_crypto::SessionKeys;
use hap_transport::record_test_support::{NonceCounter, decrypt_frame, encrypt_frame};
use httparse::{Response, Status};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

use super::{Connection, Error};

pub(super) const TLV: &str = "application/pairing+tlv8";
pub(super) const JSON: &str = "application/hap+json";
// A direct sensor, not a bridge. Include HTTP headers and chunk framing.
const MAX_REPLY: usize = 64 * 1024;
const MAX_PAIRING: usize = 4096;
// HAP section 6.5: two-byte size, at most 1024 bytes, authentication tag.
const BLOCK: usize = 1024;
const TAG: usize = 16;

pub(super) struct Wire {
    socket: TcpStream,
    records: Option<Records>,
}

struct Records {
    keys: SessionKeys,
    send: NonceCounter,
    receive: NonceCounter,
}

impl Wire {
    pub(super) async fn connect(connection: Connection) -> Result<Self, Error> {
        let socket = TcpStream::connect(connection.0).await?;
        Ok(Self {
            socket,
            records: None,
        })
    }

    pub(super) fn secure(&mut self, keys: SessionKeys) {
        self.records = Some(Records {
            keys,
            send: NonceCounter::new(),
            receive: NonceCounter::new(),
        });
    }

    pub(super) async fn request(
        &mut self,
        path: &'static str,
        payload: &[u8],
    ) -> Result<Vec<u8>, Error> {
        let (method, mime, limit) = if path == "/accessories" {
            ("GET", JSON, MAX_REPLY)
        } else {
            ("POST", TLV, MAX_PAIRING)
        };
        let address = self.socket.peer_addr()?;
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {address}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        ).into_bytes();
        request.extend_from_slice(payload);
        if let Some(records) = &mut self.records {
            request = encrypt_frame(&records.keys.write_key, &mut records.send, &request)
                .or(Err(Error::Unavailable))?;
        }
        self.socket.write_all(&request).await?;
        let mut buffer = Vec::new();
        loop {
            self.receive(&mut buffer).await?;
            if buffer.len() > limit {
                return Err(Error::InvalidResponse);
            }
            if let Some(body) = response(&buffer, mime)? {
                return Ok(body);
            }
        }
    }

    async fn receive(&mut self, buffer: &mut Vec<u8>) -> Result<(), Error> {
        let mut block = [0; BLOCK + TAG + 2];
        let Some(records) = &mut self.records else {
            let count = self.socket.read(&mut block).await?;
            if count == 0 {
                return Err(Error::Unavailable);
            }
            buffer.extend_from_slice(&block[..count]);
            return Ok(());
        };
        let size = self.socket.read_u16_le().await?;
        if !(1..=BLOCK).contains(&usize::from(size)) {
            return Err(Error::InvalidResponse);
        }
        block[..2].copy_from_slice(&size.to_le_bytes());
        self.socket
            .read_exact(&mut block[2..2 + usize::from(size) + TAG])
            .await?;
        let plain = decrypt_frame(&records.keys.read_key, &mut records.receive, &block)
            .or(Err(Error::InvalidResponse))?
            .ok_or(Error::InvalidResponse)?;
        buffer.extend(plain);
        Ok(())
    }
}

pub(super) fn response(buffer: &[u8], mime: &str) -> Result<Option<Vec<u8>>, Error> {
    let mut headers = [httparse::EMPTY_HEADER; 32];
    let mut reply = Response::new(&mut headers);
    let Status::Complete(start) = reply.parse(buffer).or(Err(Error::InvalidResponse))? else {
        return Ok(None);
    };
    if reply.code != Some(200)
        || !reply.headers.iter().any(|h| {
            h.name.eq_ignore_ascii_case("content-type")
                && h.value.eq_ignore_ascii_case(mime.as_bytes())
        })
    {
        return Err(Error::InvalidResponse);
    }
    let mut framing = reply.headers.iter().filter(|h| {
        h.name.eq_ignore_ascii_case("content-length")
            || h.name.eq_ignore_ascii_case("transfer-encoding")
    });
    let header = framing.next().ok_or(Error::InvalidResponse)?;
    if framing.next().is_some() {
        return Err(Error::InvalidResponse);
    }
    framed_body(header, &buffer[start..])
}

fn framed_body(header: &httparse::Header<'_>, body: &[u8]) -> Result<Option<Vec<u8>>, Error> {
    if header.name.eq_ignore_ascii_case("transfer-encoding") {
        return if header.value.eq_ignore_ascii_case(b"chunked") {
            chunks(body)
        } else {
            Err(Error::InvalidResponse)
        };
    }
    let size: usize = std::str::from_utf8(header.value)
        .or(Err(Error::InvalidResponse))?
        .parse()
        .or(Err(Error::InvalidResponse))?;
    if size > MAX_REPLY || body.len() > size {
        return Err(Error::InvalidResponse);
    }
    Ok((body.len() == size).then(|| body.to_vec()))
}

fn chunks(mut input: &[u8]) -> Result<Option<Vec<u8>>, Error> {
    let mut body = Vec::new();
    loop {
        let Status::Complete((offset, size)) =
            httparse::parse_chunk_size(input).or(Err(Error::InvalidResponse))?
        else {
            return Ok(None);
        };
        let size = usize::try_from(size).or(Err(Error::InvalidResponse))?;
        if size > MAX_REPLY {
            return Err(Error::InvalidResponse);
        }
        let Some((chunk, rest)) = input[offset..].split_at_checked(size) else {
            return Ok(None);
        };
        if rest.len() < 2 {
            return Ok(None);
        }
        input = rest.strip_prefix(b"\r\n").ok_or(Error::InvalidResponse)?;
        if size == 0 {
            return input
                .is_empty()
                .then_some(Some(body))
                .ok_or(Error::InvalidResponse);
        }
        body.extend_from_slice(chunk);
    }
}
