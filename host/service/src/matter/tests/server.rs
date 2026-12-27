//! A disposable controller and accessory. The controller's cached data
//! deliberately disagrees with the device's live read.

use std::{
    fs::{Permissions, set_permissions},
    os::unix::fs::PermissionsExt,
    sync::{Arc, Mutex},
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{
    net::{UnixListener, UnixStream},
    sync::{Notify, broadcast},
    task::{JoinHandle, JoinSet},
};
use tokio_tungstenite::{accept_async, tungstenite::Message};

use super::{Capability, SwitchState};

pub(super) const FABRIC: u64 = 18_000_000_000_000_000_123;
pub(super) const CODE: &str = "35325335079";

pub(super) struct Server {
    pub(super) dir: TempDir,
    pub(super) peer: Arc<Mutex<Accessory>>,
    events: broadcast::Sender<Value>,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    pub(super) async fn new(kind: Capability) -> Self {
        // Relative paths fit macOS sockaddr_un even in a deep checkout.
        let dir = tempfile::tempdir_in(".").unwrap();
        let path = dir.path().join("ws.sock");
        let listener = UnixListener::bind(&path).unwrap();
        set_permissions(dir.path(), Permissions::from_mode(0o750)).unwrap();
        set_permissions(path, Permissions::from_mode(0o660)).unwrap();
        let peer = Arc::new(Mutex::new(Accessory::new(kind)));
        let events = broadcast::channel(16).0;
        let task = tokio::spawn(serve(listener, peer.clone(), events.clone()));
        Self {
            dir,
            peer,
            events,
            task,
        }
    }

    pub(super) fn event(&self, event: Value) {
        self.events.send(event).unwrap();
    }
}

async fn serve(
    listener: UnixListener,
    peer: Arc<Mutex<Accessory>>,
    events: broadcast::Sender<Value>,
) {
    let mut sessions = JoinSet::new();
    loop {
        tokio::select! {
            result = sessions.join_next(), if !sessions.is_empty() => {result.unwrap().unwrap();}
            accepted = listener.accept() => {
                sessions.spawn(session(accepted.unwrap().0,peer.clone(),events.subscribe()));
            }
        }
    }
}

#[derive(PartialEq)]
pub(super) enum Fault {
    LoseReply,
    WrongId,
    DropAfterRead,
}

pub(super) struct Accessory {
    pub(super) node: Value,
    pub(super) attributes: Value,
    pub(super) joined: bool,
    pub(super) fabric: u64,
    pub(super) schema: u16,
    pub(super) duplicate: bool,
    pub(super) sent: Vec<SwitchState>,
    pub(super) fault: Option<Fault>,
    pub(super) delay: Option<Arc<Notify>>,
    pub(super) hold_read: Option<Arc<Notify>>,
    pub(super) status: Option<u16>,
    pub(super) path_status: Option<Value>,
}

impl Accessory {
    fn new(kind: Capability) -> Self {
        let (device, cluster, path, initial) = match kind {
            Capability::Temperature => (770, 1026, "1/1026/0", json!(-1050)),
            Capability::RelativeHumidity => (775, 1029, "1/1029/0", json!(4534)),
            Capability::Power => (1296, 144, "1/144/8", json!(42000)),
            Capability::Energy => (1296, 145, "1/145/1", json!({"0":1_500_000})),
            Capability::Switch => (266, 6, "1/6/0", json!(false)),
        };
        let mut attributes = json!({
            "0/40/18":"workbench-fixture","0/29/1":[29,40],
            "1/29/0":[{"0":device,"1":1}],"1/29/1":[29,cluster],(path):initial
        });
        if kind == Capability::Switch {
            attributes["1/6/65529"] = json!([0, 1, 2]);
        }
        Self {
            node: json!({"node_id":42,"date_commissioned":"2026-01-01T00:00:00.123000","is_bridge":false,
                "available":true,"attributes":{"1/6/0":true,"1/144/8":1234}}),
            attributes,
            joined: false,
            fabric: FABRIC,
            schema: 15,
            duplicate: false,
            sent: Vec::new(),
            fault: None,
            delay: None,
            hold_read: None,
            status: None,
            path_status: None,
        }
    }

    fn read(&self, args: &Value) -> Value {
        assert_eq!(args["fabric_filtered"], true);
        let paths = args["attribute_paths"].as_array().unwrap();
        assert!(args.get("data_version_filters").is_none());
        let mut response = json!({});
        for (path, value) in self.attributes.as_object().unwrap() {
            let (_, suffix) = path.split_once('/').unwrap();
            if paths
                .iter()
                .any(|query| query == path || query == &format!("*/{suffix}"))
            {
                response[path] = value.clone();
            }
        }
        let mut report = json!({"attributes":response,"events":[]});
        if let Some(status) = &self.path_status {
            report["attribute_status"] = status.clone();
        }
        report
    }

    fn answer(&mut self, command: &str, args: &Value) -> Value {
        if command == "commission_with_code" {
            assert_eq!(
                args,
                &json!({"code":CODE,"network_only":true,"discovery_timeout_s":15})
            );
            assert!(!self.joined);
            self.joined = true;
            return self.node.clone();
        }
        if command == "start_listening" {
            return match (self.joined, self.duplicate) {
                (true, false) => json!([self.node]),
                (true, true) => json!([self.node, self.node]),
                (false, _) => json!([]),
            };
        }
        assert_eq!(args["node_id"], 42);
        assert!(self.joined);
        match command {
            "get_node" => self.node.clone(),
            "read" => self.read(args),
            "device_command" => {
                assert_eq!(args["endpoint_id"], 1);
                assert_eq!(args["cluster_id"], 6);
                assert_eq!(args["payload"], json!({}));
                let state = match args["command_name"].as_str() {
                    Some("on") => SwitchState::On,
                    Some("off") => SwitchState::Off,
                    _ => panic!("not an absolute switch command"),
                };
                self.sent.push(state);
                self.attributes["1/6/0"] = json!(state == SwitchState::On);
                Value::Null
            }
            "remove_node" => {
                self.joined = false;
                Value::Null
            }
            _ => panic!("unsupported controller command"),
        }
    }
}

async fn session(
    stream: UnixStream,
    peer: Arc<Mutex<Accessory>>,
    mut events: broadcast::Receiver<Value>,
) {
    let mut ws = accept_async(stream).await.unwrap();
    let info = {
        let accessory = peer.lock().unwrap();
        json!({"compressed_fabric_id":accessory.fabric,"schema_version":accessory.schema})
    };
    ws.send(Message::Text(info.to_string().into()))
        .await
        .unwrap();
    let mut listening = false;
    let mut verified = false;
    let mut disconnect = false;
    while let Some(message) = tokio::select! {
        event = events.recv(), if listening => event.ok().map(|event| Message::Text(event.to_string().into())),
        request = ws.next() => {
            let Some(Ok(Message::Text(text))) = request else {return};
            let request:Value = serde_json::from_str(&text).unwrap();
            let command = request["command"].as_str().unwrap();
            let id = &request["message_id"];
            let (reply,delay) = {
                let mut accessory = peer.lock().unwrap();
                if command == "device_command" {
                    assert!(verified, "the live read must use this same connection");
                }
                if command == "read" {
                    verified = true;
                    disconnect = accessory.fault == Some(Fault::DropAfterRead);
                }
                let result = accessory.answer(command,&request["args"]);
                listening = command == "start_listening";
                let mutation = matches!(command,"device_command" | "commission_with_code" | "remove_node");
                if mutation && accessory.fault == Some(Fault::LoseReply) {return;}
                let reply = if accessory.fault == Some(Fault::WrongId) {
                    json!({"message_id":"wrong","result":result})
                } else if let Some(status) = accessory.status {
                    json!({"message_id":id,"error_code":status,"details":CODE})
                } else {
                    json!({"message_id":id,"result":result})
                };
                let delay = if mutation {
                    accessory.delay.take()
                } else if command == "read" {
                    accessory.hold_read.take()
                } else {
                    None
                };
                (reply,delay)
            };
            if let Some(delay) = delay {delay.notified().await;}
            Some(Message::Text(reply.to_string().into()))
        }
    } {
        if ws.send(message).await.is_err() || disconnect {
            break;
        }
    }
}
