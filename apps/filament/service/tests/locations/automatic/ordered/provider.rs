//! Two provider peers for one production publisher.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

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
            Capability, Catalog, Channel, DeviceError, Endpoint, Evidence, Operation, Provider,
            Sample, SourceHold, SwitchCommand, SwitchOutcome, Target,
        },
    },
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use prism3d_home_assistant::HomeAssistantDevices;
use prism3d_host::power::{Batch, Connection, PowerProvider};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

use super::{Point, id, races::Pause};

#[derive(Clone, Copy)]
struct Frame {
    point: Point,
    counter: Option<DateTime<Utc>>,
    failed: bool,
    interrupt: bool,
}

impl From<Point> for Frame {
    fn from(point: Point) -> Self {
        Self {
            point,
            counter: Some(point.at),
            failed: false,
            interrupt: false,
        }
    }
}

#[derive(Clone)]
struct Feed {
    frame: Arc<Mutex<Frame>>,
    commands: Arc<AtomicUsize>,
    pause: Pause,
}

impl Feed {
    fn new(point: Point) -> Self {
        Self {
            frame: Arc::new(Mutex::new(point.into())),
            commands: Arc::default(),
            pause: Pause::default(),
        }
    }

    async fn snapshot(&self) -> Frame {
        let frame = *self.frame.lock().unwrap();
        self.pause.after_snapshot().await;
        frame
    }
}

pub(super) struct Peer {
    pub provider: Arc<dyn PowerProvider>,
    feed: Feed,
    core: Option<(test_support::HostDatabase, JoinHandle<()>)>,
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
        Self::direct_source(point, 1)
    }

    pub fn direct_source(point: Point, source: u128) -> Self {
        let feed = Feed::new(point);
        Self {
            provider: Arc::new(Direct(feed.clone(), source)),
            feed,
            core: None,
        }
    }

    pub async fn home_assistant(point: Point) -> Self {
        let feed = Feed::new(point);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/api/websocket", get(upgrade))
            .with_state(feed.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let host = match super::support::database::selected_engine() {
            filament_service::Engine::Sqlite => test_support::HostDatabase::start_sqlite().await,
            filament_service::Engine::Postgres => {
                test_support::HostDatabase::start_postgres().await
            }
        };
        const INSERT: &str =
            "insert into home_assistant_connection (source_id, revision, url, access_token)
                     values ($1, $2, $3, 'fixture')";
        macro_rules! install {
            ($pool:expr) => {
                sqlx::query(INSERT)
                    .bind(id::<uuid::Uuid>(1))
                    .bind(id::<uuid::Uuid>(2))
                    .bind(address)
                    .execute($pool)
                    .await
                    .unwrap()
            };
        }
        match &host.pool {
            prism3d_host::HostPool::Sqlite(pool) => {
                install!(pool);
            }
            prism3d_host::HostPool::Postgres(pool) => {
                install!(pool);
            }
        }
        let clock = feed.frame.clone();
        let provider = HomeAssistantDevices::manual(host.pool.clone(), id(3))
            .with_fixture_clock(Arc::new(move || clock.lock().unwrap().now()));
        Self {
            feed,
            provider: Arc::new(provider),
            core: Some((host, server)),
        }
    }

    pub fn report(&self, point: Point) {
        *self.feed.frame.lock().unwrap() = point.into();
    }

    pub fn interrupt_monitor(&self) {
        self.feed.frame.lock().unwrap().interrupt = true;
    }

    pub fn counter(&self, at: Option<DateTime<Utc>>) {
        self.feed.frame.lock().unwrap().counter = at;
    }

    pub fn disconnect(&self) {
        self.feed.frame.lock().unwrap().failed = true;
    }

    pub fn assert_no_commands(&self) {
        assert_eq!(self.feed.commands.load(Ordering::SeqCst), 0);
    }

    pub fn pause(&self) -> &Pause {
        &self.feed.pause
    }

    pub fn host(&self) -> &prism3d_host::HostPool {
        &self.core.as_ref().unwrap().0.pool
    }
}

async fn upgrade(State(feed): State<Feed>, ws: WebSocketUpgrade) -> axum::response::Response {
    ws.on_upgrade(move |socket| session(socket, feed))
}

async fn session(mut socket: WebSocket, feed: Feed) {
    send(&mut socket, json!({"type":"auth_required"})).await;
    assert_eq!(
        receive(&mut socket).await.unwrap(),
        json!({"type":"auth","access_token":"fixture"})
    );
    send(&mut socket, json!({"type":"auth_ok"})).await;
    let frame = feed.snapshot().await;
    if frame.failed {
        return;
    }
    while let Some(request) = receive(&mut socket).await {
        let result = match request["type"].as_str().unwrap() {
            "config/entity_registry/list" => registry(),
            "get_states" => states(frame),
            _ => {
                feed.commands.fetch_add(1, Ordering::SeqCst);
                panic!("unexpected command: {request}")
            }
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

fn states(frame: Frame) -> Value {
    let point = frame.point;
    Value::Array([
        ("watts","power","kW",point.watts.map(|w| w/1000.0)),
        ("counter","energy","Wh",frame.counter.map(|_| point.kwh*1000.0)),
        ("temp","temperature","°F",Some(68.0)),
        ("rh","humidity","%",Some(33.0)),
    ].into_iter().map(|(name,class,unit,value)| json!({
        "entity_id":format!("sensor.{name}"), "last_reported": if name == "counter" { frame.counter.unwrap_or(point.at) } else { point.at },
        "state":value.map_or_else(|| "unavailable".to_owned(), |v| v.to_string()),
        "attributes":{"device_class":class, "unit_of_measurement":unit,"state_class":"total_increasing"}
    })).collect())
}

struct Direct(Feed, u128);

impl PowerProvider for Direct {
    fn cadence(&self) -> Duration {
        Duration::from_secs(30)
    }

    fn poll_power(&self) -> Operation<'_, Option<Batch>> {
        Box::pin(async move {
            let frame = self.0.snapshot().await;
            assert!(!frame.interrupt, "fixture interrupted the poll loop");
            Ok(Some(Batch {
                status: if frame.failed {
                    Err(DeviceError::Unavailable)
                } else {
                    Ok(Connection::Connected)
                },
                captured_at: frame.now(),
                prior_outages: Vec::new(),
                outages_lost: false,
                samples: catalog(self.1)
                    .targets()
                    .filter_map(|target| frame.sample(target))
                    .collect(),
            }))
        })
    }
}

fn catalog(source: u128) -> Catalog {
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
            source: id(source),
            revision: id(2),
        },
        id(3),
        channels,
    )
    .unwrap()
}

impl Provider for Direct {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async { Ok(Some(catalog(self.1))) })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            let frame = *self.0.frame.lock().unwrap();
            let target = Target {
                endpoint,
                revision: id(2),
            };
            Ok(Box::new(Held(
                catalog(self.1),
                frame,
                target,
                self.0.commands.clone(),
            )) as Box<dyn SourceHold>)
        })
    }
}

struct Held(Catalog, Frame, Target, Arc<AtomicUsize>);

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        &self.0
    }

    fn now(&self) -> DateTime<Utc> {
        super::now()
    }

    fn latest(&self) -> Option<Sample> {
        self.1.sample(self.2)
    }

    fn set_switch<'a>(self: Box<Self>, _: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        self.3.fetch_add(1, Ordering::SeqCst);
        panic!("a dryer cannot receive a command")
    }
}

impl Frame {
    fn now(self) -> DateTime<Utc> {
        self.point.at.max(self.counter.unwrap_or(self.point.at))
    }

    fn sample(&self, target: Target) -> Option<Sample> {
        let mut at = self.point.at;
        let (unit, value) = match target.endpoint.channel.capability {
            Capability::Power => (Unit::Watts, self.point.watts),
            Capability::Energy => {
                at = self.counter?;
                (Unit::KilowattHours, Some(self.point.kwh))
            }
            Capability::RelativeHumidity => (Unit::Percent, Some(33.)),
            Capability::Temperature => (Unit::Celsius, Some(20.)),
            Capability::Switch => panic!("the meter has no switch"),
        };
        let reading = value
            .filter(|_| !self.failed)
            .map_or(Reading::Unavailable, |n| Reading::Available {
                value: Finite::new(n).unwrap(),
                target: None,
                quality: Quality::Measured,
            });
        let observation = u128::try_from(at.timestamp_micros()).unwrap();
        Some(
            Sample::new(
                target,
                id(observation),
                at,
                at + TimeDelta::seconds(90),
                Evidence::Measurement { unit, reading },
            )
            .unwrap(),
        )
    }
}
