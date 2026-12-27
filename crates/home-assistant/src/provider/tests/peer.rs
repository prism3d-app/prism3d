//! An authenticated loopback Core, including registry changes during a read.

use std::sync::{Arc, Mutex};

use axum::{
    Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    routing::get,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::Notify, task::JoinHandle};
use uuid::Uuid;

use super::{
    Capability, SwitchState, Target,
    conformance::{at, target},
};

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) enum Fault {
    #[default]
    Healthy,
    Disconnect,
    DuplicateRegistry,
    DuplicateState,
    DuplicateDevice,
    OversizedAreas,
    ChangeOwner,
    LoseReply,
    Reject,
}

pub(super) struct Core {
    pub token: &'static str,
    // Installed-process tests cannot inject the in-process fixture clock.
    pub report_on_read: bool,
    pub registry: Vec<Value>,
    pub states: Vec<Value>,
    pub fault: Fault,
    pub sent: Vec<Value>,
    pub wait_at: Option<(&'static str, Arc<Pause>)>,
}

#[derive(Default)]
pub(super) struct Pause {
    pub waiting: Notify,
    pub resume: Notify,
}

impl Core {
    fn new(capability: Capability) -> Self {
        let (entity, state, class, unit) = match capability {
            Capability::Switch => ("switch.outlet", "off", "outlet", ""),
            Capability::Power => ("sensor.watts", "0.042", "power", "kW"),
            Capability::Temperature => ("sensor.temp", "68", "temperature", "°F"),
            Capability::RelativeHumidity => ("sensor.rh", "48", "humidity", "%"),
            Capability::Energy => ("sensor.energy", "1500", "energy", "Wh"),
        };
        Self {
            token: "fixture",
            report_on_read: false,
            registry: vec![json!({
                "entity_id": entity, "device_id": Uuid::from_u128(4).simple().to_string(),
                "id": Uuid::from_u128(5).simple().to_string(),
            })],
            states: vec![json!({
                "entity_id": entity, "state": state, "last_reported": at(20).to_rfc3339(),
                "attributes": { "device_class": class, "unit_of_measurement": unit, "state_class": "total_increasing" }
            })],
            fault: Fault::Healthy,
            sent: Vec::new(),
            wait_at: None,
        }
    }

    pub fn recover(&mut self, late: bool) {
        self.fault = Fault::Healthy;
        let state = &mut self.states[0];
        state["last_reported"] = json!(at(if late { 25 } else { 40 }).to_rfc3339());
        if !late {
            state["state"] = if state["entity_id"] == "switch.outlet" {
                json!("on")
            } else {
                json!("0")
            };
        }
    }

    fn readings(&self) -> Value {
        let mut states = self.states.clone();
        if self.report_on_read {
            let now = chrono::Utc::now();
            for state in &mut states {
                state["last_reported"] = json!(now);
            }
        }
        if self.fault == Fault::DuplicateState {
            states.push(states[0].clone());
        }
        json!(states)
    }

    fn result(&mut self, request: Value) -> Option<Value> {
        let id = request["id"].clone();
        let result = match request["type"].as_str().unwrap() {
            "ping" => return Some(json!({"type":"pong", "id":id})),
            "config/device_registry/list" if self.fault == Fault::DuplicateDevice => json!([
                {"id":Uuid::from_u128(4),"name":"First"},
                {"id":Uuid::from_u128(4).simple().to_string(),"name":"Second"}
            ]),
            "config/device_registry/list" => json!([{
                "id": Uuid::from_u128(4).simple().to_string(),
                "name":"Plug", "name_by_user":"Bench plug", "area_id":"shop"
            }]),
            "config/area_registry/list" if self.fault == Fault::OversizedAreas => {
                Value::Array(vec![json!({"area_id":"shop", "name":"Workshop"}); 16_385])
            }
            "config/area_registry/list" => json!([{"area_id":"shop", "name":"Workshop"}]),
            "config/entity_registry/list" => {
                let mut registry = self.registry.clone();
                if self.fault == Fault::DuplicateRegistry {
                    registry.push(registry[0].clone());
                }
                if self.fault == Fault::ChangeOwner && id == 3 {
                    registry[0]["device_id"] = json!(Uuid::from_u128(42));
                }
                json!(registry)
            }
            "get_states" => self.readings(),
            "call_service" => {
                self.sent.push(request);
                if self.fault == Fault::LoseReply {
                    return None;
                }
                Value::Null
            }
            other => panic!("unexpected Core command {other}"),
        };
        Some(json!({"id": id, "type":"result", "success":true, "result": result}))
    }

    pub fn handoffs(&self) -> Vec<(Target, SwitchState)> {
        self.sent.iter().map(|request| {
            let state = match request["service"].as_str().unwrap() {
                "turn_on" => SwitchState::On,
                "turn_off" => SwitchState::Off,
                other => panic!("unexpected service {other}"),
            };
            assert_eq!(*request, json!({
                "id":4, "type":"call_service", "domain":"switch", "service":request["service"],
                "target":{"entity_id":"switch.outlet"}
            }));
            (target(Capability::Switch), state)
        }).collect()
    }
}

pub(super) struct Peer {
    pub core: Arc<Mutex<Core>>,
    pub address: String,
    pub port: u16,
    server: JoinHandle<()>,
}

impl Peer {
    pub async fn start(capability: Capability, path: &str) -> Self {
        let core = Arc::new(Mutex::new(Core::new(capability)));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = Router::new()
            .route(path, get(upgrade))
            .with_state(core.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            core,
            address: format!("http://{addr}"),
            port: addr.port(),
            server,
        }
    }

    pub fn change(&self, apply: impl FnOnce(&mut Core)) {
        apply(&mut self.core.lock().unwrap());
    }

    pub fn pause(&self, on: &'static str) -> Arc<Pause> {
        let pause = Arc::new(Pause::default());
        self.change(|core| core.wait_at = Some((on, pause.clone())));
        pause
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn upgrade(
    State(core): State<Arc<Mutex<Core>>>,
    ws: WebSocketUpgrade,
) -> axum::response::Response {
    ws.on_upgrade(move |socket| session(core, socket))
}

async fn session(core: Arc<Mutex<Core>>, mut socket: WebSocket) {
    send(&mut socket, json!({"type":"auth_required"})).await;
    let request = receive(&mut socket).await.unwrap();
    let (token, fault) = {
        let core = core.lock().unwrap();
        (core.token, core.fault)
    };
    if fault == Fault::Disconnect {
        return;
    }
    if request != json!({"type":"auth","access_token":token}) || fault == Fault::Reject {
        send(&mut socket, json!({"type":"auth_invalid","message":token})).await;
        return;
    }
    send(&mut socket, json!({"type":"auth_ok"})).await;
    while let Some(request) = receive(&mut socket).await {
        let pause = core.lock().unwrap().wait_at.clone();
        let result = core.lock().unwrap().result(request.clone());
        if let Some((kind, pause)) = pause
            && request["type"] == kind
        {
            pause.waiting.notify_one();
            pause.resume.notified().await;
        }
        let Some(reply) = result else { return };
        send(&mut socket, reply).await;
    }
}

async fn receive(socket: &mut WebSocket) -> Option<Value> {
    let Some(Ok(Message::Text(text))) = socket.recv().await else {
        return None;
    };
    Some(serde_json::from_str(&text).unwrap())
}

async fn send(socket: &mut WebSocket, value: Value) {
    let _ = socket.send(Message::Text(value.to_string().into())).await;
}
