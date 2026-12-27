//! The production subscriber talks to an in-process TLS broker, never to a
//! workshop, Core or a system broker. The fixture owns both ends of the wire.

mod broker;
mod limits;

use std::sync::atomic::{AtomicI64, Ordering};

use prism3d_contracts::{
    host::devices_v1::{Capability, Evidence, Freshness, SwitchState, Target},
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use serde_json::json;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::*;
use crate::device_conformance as conformance;
use broker::{Broker, Session};
use conformance::{Event, Fixture, at, source, target, watts};

const SCOPE: &str = "shop/bench";
const STATUS: &str = "shop/bench/online";
const METER: &str = "shop/bench/meter";
const PASSWORD: &str = "fixture-only";

fn registration(kind: Capability) -> Registration {
    let target = target(kind);
    Registration::new(
        source(),
        target.endpoint.generation,
        target.endpoint.channel.device,
        SCOPE,
        STATUS.into(),
        vec![Mapping {
            topic: METER.into(),
            id: target.endpoint.channel.id,
            capability: kind,
        }],
    )
    .unwrap()
}

fn connection(broker: &Broker, password: &str) -> Connection {
    Connection::new(
        Ipv4Addr::new(192, 168, 1, 20),
        broker.ca_der.clone(),
        "viewer".into(),
        password.into(),
    )
    .unwrap()
    .loopback(broker.port)
}

fn heartbeat(time: i64, online: bool) -> Vec<u8> {
    serde_json::to_vec(&json!({"observed_at":at(time), "online":online})).unwrap()
}

fn measurement(time: i64, value: f64, unit: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({"observed_at":at(time), "value":value, "unit":unit})).unwrap()
}

struct Device {
    adapter: Mqtt,
    broker: Broker,
    time: Arc<AtomicI64>,
    session: Mutex<Session>,
}

impl Device {
    async fn start(kind: Capability) -> Self {
        let broker = Broker::start().await;
        let time = Arc::new(AtomicI64::new(20));
        let clock = time.clone();
        let adapter = Mqtt {
            clock: Clock::new(move || at(clock.load(Ordering::SeqCst))),
            ..Mqtt::default()
        };
        adapter
            .configure(None, registration(kind), connection(&broker, PASSWORD))
            .await
            .unwrap();
        let session = broker.accept().await;
        assert_eq!(session.topics, [STATUS, METER]);
        assert!(session.login.as_ref().unwrap().validate("viewer", PASSWORD));
        let device = Self {
            adapter,
            broker,
            time,
            session: Mutex::new(session),
        };
        device.wait_connected().await;
        device
    }

    async fn changes(&self) -> watch::Receiver<Live> {
        let mut changes = self.adapter.updates().await;
        changes.borrow_and_update();
        changes
    }

    async fn wait_connected(&self) {
        let mut updates = self.changes().await;
        timeout(Duration::from_secs(5), updates.wait_for(|v| v.connected))
            .await
            .unwrap()
            .unwrap();
    }

    async fn send(&self, topic: &str, payload: &[u8], retained: bool) {
        let mut changes = self.changes().await;
        self.session
            .lock()
            .await
            .publish(topic, payload, retained)
            .await;
        timeout(Duration::from_secs(5), changes.changed())
            .await
            .unwrap()
            .unwrap();
    }

    async fn meter() -> Self {
        let device = Self::start(Capability::Power).await;
        device.send(STATUS, &heartbeat(20, true), true).await;
        device.send(METER, &measurement(20, 42.0, "W"), true).await;
        device
    }

    async fn replace(&self, generation: bool) {
        let mut next = registration(Capability::Power);
        let prior = self.adapter.version().await;
        next.version.revision = Uuid::new_v4().into();
        if generation {
            next.generation = Uuid::from_u128(60).into();
        }
        self.adapter
            .configure(Some(prior), next, connection(&self.broker, "changed"))
            .await
            .unwrap();
        let session = self.broker.accept().await;
        assert!(
            session
                .login
                .as_ref()
                .unwrap()
                .validate("viewer", "changed")
        );
        let old = std::mem::replace(&mut *self.session.lock().await, session);
        old.assert_read_only().await;
        self.wait_connected().await;
    }

    async fn stop(self) {
        let version = self.adapter.version().await;
        self.adapter.disable(version).await.unwrap();
        self.session.into_inner().assert_read_only().await;
        assert_eq!(self.adapter.discover().await, Ok(None));
    }

    async fn latest(&self) -> Option<Sample> {
        self.hold(target(Capability::Power).endpoint)
            .await
            .unwrap()
            .latest()
    }
}

impl Mqtt {
    async fn updates(&self) -> watch::Receiver<Live> {
        self.subscription
            .read()
            .await
            .active
            .as_ref()
            .unwrap()
            .live
            .clone()
    }

    async fn version(&self) -> SourceVersion {
        self.subscription
            .read()
            .await
            .active
            .as_ref()
            .unwrap()
            .registration
            .version
    }
}

impl Provider for Device {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        self.adapter.discover()
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        self.adapter.hold(endpoint)
    }
}

impl Fixture for Device {
    async fn event(&self, event: Event) {
        match event {
            Event::RotateCredentials => self.replace(false).await,
            Event::ReplaceGeneration => self.replace(true).await,
            Event::DuplicateDiscovery => {
                self.send(METER, &measurement(20, 17.0, "W"), false).await;
            }
            Event::Disconnect => {
                self.time.store(30, Ordering::SeqCst);
                self.send(STATUS, &heartbeat(30, false), false).await;
            }
            Event::LateReport => {
                self.send(METER, &measurement(25, 17.0, "W"), true).await;
            }
            Event::Reconnect => {
                self.time.store(40, Ordering::SeqCst);
                self.send(STATUS, &heartbeat(40, true), false).await;
                self.send(METER, &measurement(40, 0.0, "W"), false).await;
            }
            Event::LoseReply | Event::ChangeSwitchOwner => panic!("no switch capability"),
        }
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        // No wire command can be valid on this read-only connection.
        self.session.try_lock().unwrap().assert_no_commands();
        Vec::new()
    }
}

#[tokio::test]
async fn meter_conformance() {
    conformance::access(Device::meter().await, Capability::Power, watts(42.0)).await;
    conformance::meter_only(Device::meter().await).await;
    conformance::replacement(Device::meter().await).await;
    conformance::reconnect(Device::meter().await).await;
    conformance::ambiguous_discovery(Device::meter().await).await;
}

#[tokio::test]
async fn climate_and_cumulative_energy_require_the_same_grants_as_power() {
    for (kind, value, unit, normalized, expected) in [
        (Capability::Temperature, 68.0, "°F", Unit::Celsius, 20.0),
        (Capability::RelativeHumidity, 45.0, "%", Unit::Percent, 45.0),
        (Capability::Energy, 1500.0, "Wh", Unit::KilowattHours, 1.5),
    ] {
        let device = Device::start(kind).await;
        device
            .send(METER, &measurement(20, value, unit), true)
            .await;
        device.send(STATUS, &heartbeat(20, true), true).await;
        let evidence = Evidence::Measurement {
            unit: normalized,
            reading: Reading::Available {
                value: Finite::new(expected).unwrap(),
                target: None,
                quality: Quality::Measured,
            },
        };
        conformance::access(device, kind, evidence).await;
    }
}

#[tokio::test]
async fn reconnect_resubscribes_without_replaying_commands_or_reviving_retained_data() {
    let mut device = Device::meter().await;
    let sample = device.latest().await.unwrap();
    device.time.store(25, Ordering::SeqCst);
    device
        .send(METER, &measurement(20, 0.042, "kW"), false)
        .await;
    assert_eq!(device.latest().await, Some(sample));
    // Disconnect after a backwards wall-clock correction. The old report
    // and the last delivery were both later than this corrected time.
    device.time.store(10, Ordering::SeqCst);
    let mut changes = device.changes().await;
    drop(device.session.into_inner());
    timeout(Duration::from_secs(5), changes.wait_for(|v| !v.connected))
        .await
        .unwrap()
        .unwrap();
    let next = device.broker.accept().await;
    assert_eq!(next.topics, [STATUS, METER]);
    device.session = Mutex::new(next);
    device.wait_connected().await;
    let gap = device.latest().await.unwrap();
    assert_eq!(gap.observed_at(), at(25));
    assert_eq!(gap.freshness(at(30)), Freshness::Unavailable);
    device.time.store(30, Ordering::SeqCst);
    device.send(STATUS, &heartbeat(20, true), true).await;
    device.send(METER, &measurement(20, 42.0, "W"), true).await;
    assert_eq!(device.latest().await, Some(gap));
    device.send(STATUS, &heartbeat(30, true), false).await;
    assert_eq!(device.latest().await, Some(gap));
    device.event(Event::Reconnect).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(0.0));
    device.stop().await;
}
