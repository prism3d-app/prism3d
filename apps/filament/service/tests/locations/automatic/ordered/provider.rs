//! Two test publishers: a direct meter and an authenticated Core speaking
//! to the production adapter. No subscription, command or external host.

use std::sync::{Arc, Mutex};

use axum::{
    Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    routing::get,
};
use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            Capability, Catalog, Channel, Endpoint, Evidence, Operation, Provider, Sample,
            SourceHold, SwitchCommand, SwitchOutcome, Target,
        },
    },
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use prism3d_home_assistant::HomeAssistantDevices;
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

use super::{Point, id};

pub(super) struct Peer {
    pub provider: Arc<dyn Provider>,
    point: Arc<Mutex<Point>>,
    core: Option<(test_support::Postgres, JoinHandle<()>)>,
}

impl Drop for Peer {
    fn drop(&mut self) {
        if let Some((_, server)) = &self.core {
            server.abort();
        }
    }
}

impl Peer {
    pub fn direct(point: Point) -> Self {
        let point = Arc::new(Mutex::new(point));
        Self {
            point: point.clone(),
            provider: Arc::new(Direct(point)),
            core: None,
        }
    }

    pub async fn home_assistant(point: Point) -> Self {
        let point = Arc::new(Mutex::new(point));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/api/websocket", get(upgrade))
            .with_state(point.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let host = test_support::host_database().await;
        sqlx::query(
            "insert into home_assistant_connection (source_id, revision, url, access_token)
                     values ($1, $2, $3, 'fixture')",
        )
        .bind(id::<uuid::Uuid>(1))
        .bind(id::<uuid::Uuid>(2))
        .bind(address)
        .execute(&host.pool)
        .await
        .unwrap();
        let provider = HomeAssistantDevices::manual(host.pool.clone().into(), id(3));
        Self {
            point,
            provider: Arc::new(provider),
            core: Some((host, server)),
        }
    }

    pub async fn report(&self, point: Point) {
        *self.point.lock().unwrap() = point;
        self.provider.discover().await.unwrap().unwrap();
    }
}

async fn upgrade(
    State(point): State<Arc<Mutex<Point>>>,
    ws: WebSocketUpgrade,
) -> axum::response::Response {
    ws.on_upgrade(move |socket| async move {
        let point = *point.lock().unwrap();
        session(socket, point).await
    })
}

async fn session(mut socket: WebSocket, point: Point) {
    send(&mut socket, json!({"type":"auth_required"})).await;
    assert_eq!(
        receive(&mut socket).await.unwrap(),
        json!({"type":"auth","access_token":"fixture"})
    );
    send(&mut socket, json!({"type":"auth_ok"})).await;
    while let Some(request) = receive(&mut socket).await {
        let result = match request["type"].as_str().unwrap() {
            "config/entity_registry/list" => registry(),
            "get_states" => states(point),
            _ => panic!("unexpected command: {request}"),
        };
        send(
            &mut socket,
            json!({"type":"result","id":request["id"],"success":true,"result":result}),
        )
        .await;
    }
}

async fn send(socket: &mut WebSocket, body: Value) {
    socket
        .send(Message::Text(body.to_string().into()))
        .await
        .unwrap();
}

async fn receive(socket: &mut WebSocket) -> Option<Value> {
    let Message::Text(text) = socket.recv().await?.ok()? else {
        return None;
    };
    Some(serde_json::from_str(&text).unwrap())
}

fn registry() -> Value {
    Value::Array(["watts", "counter", "temp", "rh"].iter().zip(1u128..).map(|(name, n)| {
        json!({"entity_id":format!("sensor.{name}"), "id":uuid::Uuid::from_u128(100+n).simple().to_string(),
            "device_id":uuid::Uuid::from_u128(200+n).simple().to_string()})
    }).collect())
}

fn states(point: Point) -> Value {
    Value::Array([
        ("watts","power","kW",point.watts.map(|w| w/1000.0)),
        ("counter","energy","Wh",Some(point.kwh*1000.0)),
        ("temp","temperature","°F",Some(68.0)),
        ("rh","humidity","%",Some(33.0)),
    ].into_iter().map(|(name,class,unit,value)| json!({
        "entity_id":format!("sensor.{name}"), "last_reported": point.at,
        "state":value.map_or_else(|| "unavailable".to_owned(), |v| v.to_string()),
        "attributes":{"device_class":class, "unit_of_measurement":unit,"state_class":"total_increasing"}
    })).collect())
}

struct Direct(Arc<Mutex<Point>>);

fn catalog() -> Catalog {
    let channels = [
        Capability::Power,
        Capability::Energy,
        Capability::Temperature,
        Capability::RelativeHumidity,
    ]
    .into_iter()
    .zip(1u128..)
    .map(|(capability, n)| Channel {
        device: id(300 + n),
        id: id(400 + n),
        capability,
    });
    Catalog::new(
        SourceVersion {
            source: id(1),
            revision: id(2),
        },
        id(3),
        channels,
    )
    .unwrap()
}

impl Provider for Direct {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async { Ok(Some(catalog())) })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let point = *self.0.lock().unwrap();
            let target = Target {
                endpoint,
                revision: id(2),
            };
            Ok(Box::new(Held(catalog(), point, target)) as Box<dyn SourceHold>)
        })
    }
}

struct Held(Catalog, Point, Target);

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        &self.0
    }

    fn now(&self) -> DateTime<Utc> {
        super::now()
    }

    fn latest(&self) -> Option<Sample> {
        let (unit, value) = match self.2.endpoint.channel.capability {
            Capability::Power => (Unit::Watts, self.1.watts),
            Capability::Energy => (Unit::KilowattHours, Some(self.1.kwh)),
            Capability::RelativeHumidity => (Unit::Percent, Some(33.)),
            Capability::Temperature => (Unit::Celsius, Some(20.)),
            Capability::Switch => panic!("the meter has no switch"),
        };
        let reading = value.map_or(Reading::Unavailable, |n| Reading::Available {
            value: Finite::new(n).unwrap(),
            target: None,
            quality: Quality::Measured,
        });
        let at = self.1.at;
        let observation = u128::try_from(at.timestamp_micros()).unwrap();
        Some(
            Sample::new(
                self.2,
                id(observation),
                at,
                at + TimeDelta::seconds(90),
                Evidence::Measurement { unit, reading },
            )
            .unwrap(),
        )
    }

    fn set_switch<'a>(self: Box<Self>, _: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        panic!("a dryer cannot receive a command")
    }
}
