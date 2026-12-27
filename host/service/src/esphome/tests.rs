//! Exercise the real Host API and subscriber against an encrypted node.

mod limits;
mod peer;
mod retirement;

use std::sync::atomic::{AtomicI64, Ordering};

use esphome_client::types::{ListEntitiesSensorResponse as Entity, SensorStateResponse as State};
use prism3d_contracts::{
    host::devices_v1::{Capability, Evidence, Freshness, SwitchState, Target},
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::*;
use crate::device_conformance as conformance;
use conformance::{Event, Fixture, Workshop, assignment, at, source, target, watts};
use peer::{Node, Session, WAIT};
use retirement::admin;

fn entity(kind: Capability) -> Entity {
    let (class, unit, state_class) = match kind {
        Capability::Temperature => ("temperature", "°F", 1),
        Capability::RelativeHumidity => ("humidity", "%", 1),
        Capability::Power => ("power", "mW", 1),
        Capability::Energy => ("energy", "Wh", 2),
        Capability::Switch => panic!("not a measurement"),
    };
    Entity {
        name: "Bench sensor".into(),
        key: 73,
        device_class: class.into(),
        unit_of_measurement: unit.into(),
        state_class,
        ..Default::default()
    }
}

fn state(value: f32) -> State {
    State {
        key: 73,
        state: value,
        ..Default::default()
    }
}

fn measured(unit: Unit, value: f64) -> Evidence {
    Evidence::Measurement {
        unit,
        reading: Reading::Available {
            value: Finite::new(value).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    }
}

fn registration(sensor: Sensor, version: SourceVersion, generation: u128) -> Registration {
    Registration::new(
        version,
        Uuid::from_u128(generation).into(),
        Uuid::from_u128(4).into(),
        vec![(Uuid::from_u128(5).into(), sensor)],
    )
    .unwrap()
}

async fn probe(node: &Node, entity: Entity) -> Sensor {
    let settings = node.connection(8);
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut peer = node.list(8).await;
        peer.send(entity).await;
        peer.done().await;
        peer.closed().await;
    });
    let [sensor]: [Sensor; 1] = found.unwrap().try_into().unwrap();
    assert_eq!(sensor.name(), "Bench sensor");
    serde_json::from_slice(&serde_json::to_vec(&sensor).unwrap()).unwrap()
}

struct Device {
    adapter: EspHome,
    node: Node,
    sensor: Sensor,
    time: Arc<AtomicI64>,
    peer: Mutex<Option<Session>>,
}

impl Device {
    async fn start(kind: Capability) -> Self {
        let node = Node::start().await;
        let sensor = probe(&node, entity(kind)).await;
        assert_eq!(sensor.capability(), Some(kind));
        let time = Arc::new(AtomicI64::new(20));
        let clock = time.clone();
        let adapter = EspHome {
            clock: Clock::new(move || at(clock.load(Ordering::SeqCst))),
            ..EspHome::default()
        };
        adapter
            .prepare(
                admin(),
                None,
                registration(sensor.clone(), source(), 3),
                node.connection(8),
            )
            .await
            .unwrap()
            .apply();
        let peer = node.subscribe(8, entity(kind)).await;
        let device = Self {
            adapter,
            node,
            sensor,
            time,
            peer: Mutex::new(Some(peer)),
        };
        device.send(state(99.0)).await;
        device
    }

    async fn meter() -> Self {
        let device = Self::start(Capability::Power).await;
        device.send(state(42000.0)).await;
        device
    }

    async fn send(&self, state: State) {
        let mut lock = self.peer.lock().await;
        let peer = lock.as_mut().unwrap();
        peer.send(state).await;
        peer.sync().await;
    }

    async fn wait_error(&self, error: DeviceError) {
        let mut changes = self
            .adapter
            .source
            .read()
            .await
            .as_ref()
            .unwrap()
            .updates
            .clone();
        timeout(WAIT, changes.wait_for(|live| live.status == Err(error)))
            .await
            .unwrap()
            .unwrap();
    }

    async fn replace(&self, generation: u128, key: u8) {
        let version = self
            .adapter
            .source
            .read()
            .await
            .as_ref()
            .unwrap()
            .registration
            .version;
        let next = SourceVersion {
            revision: Uuid::from_u128(u128::from(key)).into(),
            ..version
        };
        let registration = registration(self.sensor.clone(), next, generation);
        self.adapter
            .prepare(
                admin(),
                Some(version),
                registration,
                self.node.connection(key),
            )
            .await
            .unwrap()
            .apply();
        let peer = self.node.subscribe(key, entity(Capability::Power)).await;
        self.peer.lock().await.replace(peer).unwrap().closed().await;
        self.send(state(42000.0)).await;
    }

    async fn latest(&self) -> Option<Sample> {
        self.hold(target(Capability::Power).endpoint)
            .await
            .unwrap()
            .latest()
    }

    async fn disconnect(&self) {
        self.time.store(30, Ordering::SeqCst);
        drop(self.peer.lock().await.take());
        self.wait_error(DeviceError::Unavailable).await;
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
            Event::RotateCredentials => self.replace(3, 9).await,
            Event::ReplaceGeneration => self.replace(12, 10).await,
            Event::DuplicateDiscovery => {
                self.disconnect().await;
                let mut peer = self.node.list(8).await;
                peer.send(entity(Capability::Power)).await;
                peer.send(entity(Capability::Energy)).await;
                peer.closed().await;
                self.wait_error(DeviceError::Ambiguous).await;
            }
            Event::Disconnect => self.disconnect().await,
            Event::LateReport => {
                self.time.store(25, Ordering::SeqCst);
                let peer = self.node.subscribe(8, entity(Capability::Power)).await;
                *self.peer.lock().await = Some(peer);
                self.send(state(42000.0)).await;
                self.send(state(17000.0)).await;
            }
            Event::Reconnect => {
                self.time.store(40, Ordering::SeqCst);
                self.send(state(0.0)).await;
            }
            Event::LoseReply | Event::ChangeSwitchOwner => panic!("no switch"),
        }
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.peer
            .try_lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .assert_quiet();
        Vec::new()
    }
}

#[tokio::test]
async fn read_only_meter_conformance() {
    conformance::meter_only(Device::meter().await).await;
    conformance::replacement(Device::meter().await).await;
    conformance::ambiguous_discovery(Device::meter().await).await;
    conformance::reconnect(Device::meter().await).await;
}

#[tokio::test]
async fn each_normalized_role_requires_a_current_grant_and_visible_assignment() {
    for (kind, value, unit, expected) in [
        (Capability::Temperature, 68.0, Unit::Celsius, 20.0),
        (Capability::RelativeHumidity, 75.0, Unit::Percent, 75.0),
        (Capability::Energy, 1500.0, Unit::KilowattHours, 1.5),
        (Capability::Power, 42000.0, Unit::Watts, 42.0),
    ] {
        let device = Device::start(kind).await;
        device.send(state(value)).await;
        conformance::access(device, kind, measured(unit, expected)).await;
    }
}

#[tokio::test]
async fn reused_entity_key_cannot_redirect_a_binding_after_transport_loss() {
    let workshop = Workshop::new(Device::meter().await, assignment(Capability::Power));
    assert_eq!(
        workshop.read().await.unwrap().unwrap().sample.evidence(),
        watts(42.0)
    );
    let device = &workshop.fixture;
    device.event(Event::Disconnect).await;
    assert_eq!(
        workshop.read().await.unwrap().unwrap().freshness,
        Freshness::Unavailable
    );

    let mut peer = device.node.list(8).await;
    // Same node, key, class and unit; only the entity metadata changed.
    let replacement = Entity {
        name: "Other outlet".into(),
        ..entity(Capability::Power)
    };
    peer.send(replacement).await;
    peer.done().await;
    peer.closed().await;
    device.wait_error(DeviceError::SourceChanged).await;
    assert_eq!(workshop.read().await, Err(DeviceError::SourceChanged));
    assert_eq!(device.discover().await, Err(DeviceError::SourceChanged));
    assert_eq!(
        workshop
            .devices
            .hold_edit(&workshop.grant, &workshop.admin, workshop.edit())
            .await
            .err(),
        Some(DeviceError::SourceChanged)
    );
}

#[tokio::test]
async fn reordered_inventory_and_interleaved_reports_keep_independent_series() {
    let node = Node::start().await;
    let settings = node.connection(8);
    let power = entity(Capability::Power);
    let energy = Entity {
        name: "Counter".into(),
        key: 11,
        ..entity(Capability::Energy)
    };
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut peer = node.list(8).await;
        peer.send(power.clone()).await;
        peer.send(energy.clone()).await;
        peer.done().await;
    });
    let [meter, counter]: [Sensor; 2] = found.unwrap().try_into().unwrap();
    let watts_target = target(Capability::Power);
    let mut total = target(Capability::Energy);
    total.endpoint.channel.id = Uuid::from_u128(6).into();
    let registration = Registration::new(
        source(),
        total.endpoint.generation,
        total.endpoint.channel.device,
        vec![
            (watts_target.endpoint.channel.id, meter),
            (total.endpoint.channel.id, counter),
        ],
    )
    .unwrap();
    let adapter = EspHome::default();
    adapter
        .prepare(admin(), None, registration, settings)
        .await
        .unwrap()
        .apply();
    let mut peer = node.list(8).await;
    peer.send(energy).await;
    peer.send(power).await;
    peer.done().await;
    peer.expect(20).await;
    peer.send(state(3.0)).await;
    peer.send(State {
        key: 11,
        ..state(4.0)
    })
    .await;
    // Native SensorStateResponse #25, fixed32 key 73, float 42000 mW.
    peer.send_bytes(&[0, 25, 0, 10, 13, 73, 0, 0, 0, 21, 0, 16, 36, 71])
        .await;
    peer.sync().await;
    let catalog = adapter.discover().await.unwrap().unwrap();
    assert_eq!(catalog.targets().collect::<Vec<_>>(), [watts_target]);
    peer.send(State {
        key: 11,
        ..state(1500.0)
    })
    .await;
    peer.sync().await;
    let reading = adapter
        .hold(total.endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(reading.target(), total);
    assert_eq!(reading.evidence(), measured(Unit::KilowattHours, 1.5));
    let other = adapter
        .hold(watts_target.endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(other.target(), watts_target);
    assert_eq!(other.evidence(), watts(42.0));
}
