//! Only the dedicated matter.js controller may own the directory and socket.
//! There is no configurable URL, TCP fallback or external command surface.

use std::{
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{fs::symlink_metadata, net::UnixStream, time::timeout};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use uuid::Uuid;

use super::{DeviceError, Pairing, enrollment::Node};

// A full start_listening reply can include the controller's other nodes.
const MAX_BYTES: usize = 1024 * 1024;
// Bound each complete connection, read or command, including interleaved pings.
pub(super) const DEADLINE: Duration = Duration::from_secs(5);

/// The independently verified compressed fabric ID, not just the numeric
/// FabricID (which a new CA can reuse).
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Fabric(pub u64);

pub(super) struct Controller {
    directory: PathBuf,
    pub(super) fabric: Fabric,
}

impl Controller {
    pub(super) fn new(fabric: Fabric) -> Arc<Self> {
        Arc::new(Self {
            directory: "/run/prism3d-matter".into(),
            fabric,
        })
    }

    #[cfg(test)]
    pub(super) fn fixture(directory: PathBuf, fabric: Fabric) -> Arc<Self> {
        Arc::new(Self { directory, fabric })
    }

    async fn socket(&self) -> Result<UnixStream, DeviceError> {
        let path = self.directory.join("ws.sock");
        let dir = symlink_metadata(&self.directory)
            .await
            .or(Err(DeviceError::Unavailable))?;
        let socket = symlink_metadata(&path)
            .await
            .or(Err(DeviceError::Unavailable))?;
        // Group may traverse and connect but must not replace the socket.
        if !dir.is_dir()
            || dir.mode() & 0o027 != 0
            || !socket.file_type().is_socket()
            || socket.mode() & 0o007 != 0
            || dir.uid() != socket.uid()
            || dir.gid() != socket.gid()
        {
            return Err(DeviceError::Forbidden);
        }
        let stream = UnixStream::connect(path)
            .await
            .or(Err(DeviceError::Unavailable))?;
        if stream.peer_cred().or(Err(DeviceError::Forbidden))?.uid() != dir.uid() {
            return Err(DeviceError::Forbidden);
        }
        Ok(stream)
    }

    pub(super) async fn open(&self) -> Result<Session, DeviceError> {
        timeout(DEADLINE, async {
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_BYTES))
                .max_frame_size(Some(MAX_BYTES));
            let (ws, _) =
                client_async_with_config("ws://localhost/ws", self.socket().await?, Some(config))
                    .await
                    .or(Err(DeviceError::Unavailable))?;
            let mut session = Session(ws);
            let info = session.next().await?;
            if info["schema_version"] != 15 {
                return Err(DeviceError::Unsupported);
            }
            if info["compressed_fabric_id"].as_u64() != Some(self.fabric.0) {
                return Err(DeviceError::SourceChanged);
            }
            Ok(session)
        })
        .await
        .or(Err(DeviceError::Unavailable))?
    }
}

pub(super) struct Session(WebSocketStream<UnixStream>);

impl Session {
    pub(super) async fn next(&mut self) -> Result<Value, DeviceError> {
        loop {
            match self.0.next().await {
                Some(Ok(Message::Text(text))) => {
                    return serde_json::from_str(&text).or(Err(DeviceError::InvalidReading));
                }
                Some(Ok(Message::Ping(_))) => {
                    self.0.flush().await.or(Err(DeviceError::Unavailable))?
                }
                _ => return Err(DeviceError::Unavailable),
            }
        }
    }

    // The listening socket never issues another request after start_listening.
    // An unsolicited frame cannot acknowledge a command or satisfy a live read.
    pub(super) async fn request(
        &mut self,
        command: &'static str,
        args: Value,
        limit: Duration,
    ) -> Result<Value, DeviceError> {
        timeout(limit, async {
            let id = Uuid::new_v4().to_string();
            let request = json!({"message_id":id, "command":command,"args":args});
            self.0
                .send(Message::Text(request.to_string().into()))
                .await
                .or(Err(DeviceError::Unavailable))?;
            let mut reply = self.next().await?;
            if reply["message_id"] != id || reply.get("event").is_some() {
                return Err(DeviceError::Unavailable);
            }
            if let Some(error) = reply.get("error_code") {
                return Err(match error.as_u64() {
                    Some(5) => DeviceError::SourceChanged,
                    Some(8 | 9) => DeviceError::Unsupported,
                    _ => DeviceError::Unavailable,
                });
            }
            reply
                .get_mut("result")
                .map(Value::take)
                .ok_or(DeviceError::InvalidReading)
        })
        .await
        .or(Err(DeviceError::Unavailable))?
    }

    pub(super) async fn read(&mut self, pairing: &Pairing) -> Result<Value, DeviceError> {
        let id = pairing.node_id;
        let node = self
            .request("get_node", json!({"node_id":id}), DEADLINE)
            .await?;
        Node::parse(node)?.verify(pairing)?;
        // `read` issues a Matter Read with no data-version filters. Never
        // promote get_node or subscription cache contents to fresh evidence.
        let args = json!({
            "node_id":id, "fabric_filtered":true,
            "attribute_paths":["0/40/18", "*/29/0", "*/29/1", "*/1026/0", "*/1029/0",
                "*/144/8", "*/145/1", "*/6/0", "*/6/65529"]
        });
        attributes(self.request("read", args, DEADLINE).await?)
    }
}

// A per-path failure is not a failure of unrelated measurements. Only
// tolerate concrete measurement errors: never guess which identity,
// descriptor, switch or wildcard an incomplete reply might conceal.
fn attributes(mut report: Value) -> Result<Value, DeviceError> {
    let mut values = report
        .get_mut("attributes")
        .ok_or(DeviceError::Unavailable)?
        .take();
    let map = values.as_object_mut().ok_or(DeviceError::Unavailable)?;
    if let Some(status) = report.get("attribute_status") {
        for path in status
            .as_object()
            .ok_or(DeviceError::InvalidReading)?
            .keys()
        {
            let (endpoint, attribute) = path.split_once('/').ok_or(DeviceError::InvalidReading)?;
            let id = endpoint
                .parse::<u16>()
                .or(Err(DeviceError::InvalidReading))?;
            if endpoint != id.to_string()
                || !matches!(attribute, "1026/0" | "1029/0" | "144/8" | "145/1")
            {
                return Err(DeviceError::Unavailable);
            }
            map.remove(path);
        }
    }
    Ok(values)
}
