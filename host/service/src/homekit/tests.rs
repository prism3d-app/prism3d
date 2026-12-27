//! Real Pair Setup, Pair Verify, encrypted reads and removal on loopback.

mod accessory;
mod limits;
mod publication;
mod removal;

use prism3d_contracts::{
    host::{
        devices_v1::{Capability, Evidence, SwitchState, Target},
        identity_v1::{Admission, IdentityError},
    },
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicI64, Ordering};

use super::*;
use crate::device_conformance::{self as suite, Fixture, Workshop, assignment, at, source, target};
use Capability::{RelativeHumidity, Temperature};
use accessory::{Accessory, Fault};
use removal::{no_owners, unpair};

const PIN: &str = "53417482";

fn admin() -> Administration {
    Administration {
        _guard: PermissionHold::from_guard(Admission::Profile(Uuid::from_u128(50).into()), ()),
    }
}

fn key() -> SettingsKey {
    SettingsKey::from_hex(&"35".repeat(32)).unwrap()
}

fn registration() -> Registration {
    let endpoint = target(Temperature).endpoint;
    Registration {
        version: source(),
        generation: endpoint.generation,
        device: endpoint.channel.device,
        channel: endpoint.channel.id,
    }
}

fn database(services: Vec<Value>) -> Value {
    json!({"accessories":[{"aid":1,"services":services}]})
}

pub(super) fn temperature() -> Value {
    json!({"iid":4,"type":"8A","characteristics":[
        {"iid":5,"type":"11","format":"float","perms":["pr","ev"],"unit":"celsius","value":21.5}
    ]})
}

fn humidity() -> Value {
    json!({"iid":7,"type":"00000082-0000-1000-8000-0026BB765291","characteristics":[
        {"iid":8,"type":"00000010-0000-1000-8000-0026bb765291","format":"float","perms":["pr"],"unit":"percentage","value":48}
    ]})
}

fn measurement(unit: Unit, value: f64) -> Evidence {
    Evidence::Measurement {
        unit,
        reading: Reading::Available {
            value: Finite::new(value).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    }
}

pub(super) struct Device {
    accessory: Accessory,
    pub(super) adapter: HomeKit,
    time: Arc<AtomicI64>,
}

impl Device {
    pub(super) async fn new(services: Vec<Value>) -> Self {
        let accessory = Accessory::new(database(services)).await;
        let sealed = admin()
            .pair(registration(), accessory.connection, PIN, &key())
            .await
            .unwrap();
        let mut adapter =
            HomeKit::restore(registration(), accessory.connection, &key(), &sealed).unwrap();
        let time = Arc::new(AtomicI64::new(20));
        let clock = time.clone();
        adapter.now = Arc::new(move || at(clock.load(Ordering::SeqCst)));
        Self {
            accessory,
            adapter,
            time,
        }
    }

    pub(super) async fn poll(&self, second: i64) -> Poll {
        self.time.store(second, Ordering::SeqCst);
        self.adapter.poll().await.unwrap()
    }

    async fn snapshot(&self) -> Vec<u8> {
        self.adapter.snapshot(source(), &key()).await.unwrap()
    }

    fn restore(&self, sealed: &[u8]) -> HomeKit {
        HomeKit::restore(registration(), self.accessory.connection, &key(), sealed).unwrap()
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
    async fn event(&self, _: suite::Event) {
        panic!("the shared event cases require power or switch support")
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.accessory.assert_read_only();
        Vec::new()
    }
}

#[tokio::test]
async fn shared_sensor_conformance_checks_both_roles_without_core() {
    suite::access(
        Device::new(vec![temperature()]).await,
        Temperature,
        measurement(Unit::Celsius, 21.5),
    )
    .await;
    suite::access(
        Device::new(vec![humidity()]).await,
        RelativeHumidity,
        measurement(Unit::Percent, 48.0),
    )
    .await;
}

#[tokio::test]
async fn only_current_admin_grants_can_manage_pairings() {
    let w = Workshop::new(
        Device::new(vec![temperature()]).await,
        assignment(Temperature),
    );
    for caller in [&w.member, &w.viewer] {
        assert_eq!(
            Administration::hold(&*w.host, caller).await.err(),
            Some(DeviceError::Identity(IdentityError::Forbidden))
        );
    }
    let admin = Administration::hold(&*w.host, &w.admin).await.unwrap();
    let adapter = &w.fixture.adapter;
    let mut wrong = source();
    wrong.revision = Uuid::from_u128(901).into();
    assert_eq!(
        admin.removal(adapter, wrong, no_owners()).await.err(),
        Some(Error::Changed)
    );
    let admin = Administration::hold(&*w.host, &w.admin).await.unwrap();
    admin
        .removal(adapter, source(), no_owners())
        .await
        .unwrap()
        .revoke();
    assert_eq!(adapter.discover().await, Ok(None));
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
    assert!(w.fixture.accessory.state.lock().await.controller.is_some());
    w.host.revoked.store(true, Ordering::SeqCst);
    assert_eq!(
        Administration::hold(&*w.host, &w.admin).await.err(),
        Some(DeviceError::Identity(IdentityError::NotAdmitted))
    );
}

#[tokio::test]
async fn existing_pairing_and_bad_pin_leave_ownership_untouched() {
    let peer = Accessory::new(database(vec![temperature()])).await;
    let permit = admin();
    assert_eq!(
        permit
            .pair(registration(), peer.connection, "23456781", &key())
            .await,
        Err(Error::Rejected)
    );
    assert_eq!(peer.state.lock().await.controller, None);
    let sealed = permit
        .pair(registration(), peer.connection, PIN, &key())
        .await
        .unwrap();
    let owner = peer.state.lock().await.controller.clone();
    assert_eq!(
        permit
            .pair(registration(), peer.connection, PIN, &key())
            .await,
        Err(Error::Conflict)
    );
    assert_eq!(peer.state.lock().await.controller, owner);
    let adapter = HomeKit::restore(registration(), peer.connection, &key(), &sealed).unwrap();
    assert_eq!(
        adapter.poll().await.unwrap().samples[0].evidence(),
        measurement(Unit::Celsius, 21.5)
    );
}

#[tokio::test]
async fn restart_preserves_ids_not_samples_and_outages_do_not_become_zero() {
    let d = Device::new(vec![humidity(), temperature()]).await;
    assert_eq!(
        d.adapter.snapshot(source(), &key()).await,
        Err(Error::Changed)
    );
    let catalog = d.discover().await.unwrap().unwrap();
    assert_eq!(catalog.targets().count(), 2);
    let sealed = d.snapshot().await;
    let mut restarted = d.restore(&sealed);
    restarted.now = d.adapter.now.clone();
    let endpoint = target(Temperature).endpoint;
    assert_eq!(restarted.hold(endpoint).await.unwrap().latest(), None);
    let w = Workshop::new(
        Device {
            adapter: restarted,
            ..d
        },
        assignment(Temperature),
    );
    let device = &w.fixture;
    device.accessory.state.lock().await.fault = Fault::Offline;
    assert_eq!(device.poll(30).await.status, Err(DeviceError::Unavailable));
    let gap = w.read().await.unwrap().unwrap();
    assert_eq!(gap.freshness, Freshness::Unavailable);
    assert_eq!(
        gap.sample.evidence(),
        Evidence::Measurement {
            unit: Unit::Celsius,
            reading: Reading::Unavailable
        }
    );
    device.time.store(25, Ordering::SeqCst);
    assert_eq!(
        device.adapter.poll().await.unwrap_err(),
        DeviceError::NotFresh
    );
    assert_eq!(w.read().await.unwrap(), Some(gap));
    {
        let mut state = device.accessory.state.lock().await;
        state.fault = Fault::None;
        state.database = database(vec![temperature(), humidity()]);
    }
    assert_eq!(device.poll(40).await.status, Ok(()));
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(live.sample.target(), target(Temperature));
    assert_eq!(live.sample.evidence(), measurement(Unit::Celsius, 21.5));
    assert_eq!(live.freshness, Freshness::Fresh);
    device.time.store(130, Ordering::SeqCst);
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Stale);
    device.accessory.state.lock().await.fault = Fault::Tamper;
    assert_eq!(device.poll(140).await.status, Err(DeviceError::Unavailable));
    assert_eq!(
        w.read().await.unwrap().unwrap().freshness,
        Freshness::Unavailable
    );
}

#[tokio::test]
async fn busy_or_malformed_verification_is_an_outage_not_a_permanent_identity_change() {
    let d = Device::new(vec![temperature()]).await;
    d.poll(20).await;
    for (at_second, fault) in [(30, Fault::Busy), (40, Fault::MalformedVerify)] {
        d.accessory.state.lock().await.fault = fault;
        assert_eq!(
            d.poll(at_second).await.status,
            Err(DeviceError::Unavailable)
        );
        let held = d.hold(target(Temperature).endpoint).await.unwrap();
        assert_eq!(
            held.latest().unwrap().freshness(at(at_second)),
            Freshness::Unavailable
        );
    }
    d.accessory.state.lock().await.fault = Fault::None;
    let recovered = d.poll(50).await;
    assert_eq!(recovered.status, Ok(()));
    assert_eq!(
        recovered.samples[0].evidence(),
        measurement(Unit::Celsius, 21.5)
    );
}

#[tokio::test]
async fn a_replacement_at_the_same_address_or_a_revoked_controller_cannot_rebind() {
    let d = Device::new(vec![temperature()]).await;
    d.poll(20).await;
    let sealed = d.snapshot().await;
    d.accessory.state.lock().await.replacement = true;
    let rejected = d.poll(30).await;
    assert_eq!(rejected.status, Err(DeviceError::SourceChanged));
    assert_eq!(
        rejected.samples[0].freshness(at(30)),
        Freshness::Unavailable
    );
    assert_eq!(
        d.hold(target(Temperature).endpoint).await.err(),
        Some(DeviceError::SourceChanged)
    );
    assert_eq!(unpair(&d.adapter).await, Err(Error::Stale));
    {
        let mut state = d.accessory.state.lock().await;
        assert!(state.controller.take().is_some());
        state.replacement = false;
    }
    let adapter = d.restore(&sealed);
    assert_eq!(adapter.discover().await, Err(DeviceError::SourceChanged));
    assert_eq!(d.accessory.state.lock().await.controller, None);
}

#[tokio::test]
async fn reused_characteristic_and_ambiguous_registry_refuse_the_old_assignment() {
    let d = Device::new(vec![temperature()]).await;
    let w = Workshop::new(d, assignment(Temperature));
    let d = &w.fixture;
    d.poll(20).await;
    let sealed = d.snapshot().await;
    let mut moved = temperature();
    moved["iid"] = json!(9);
    d.accessory.state.lock().await.database = database(vec![moved]);
    assert_eq!(d.poll(30).await.status, Err(DeviceError::SourceChanged));
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
    assert_eq!(
        w.devices
            .hold_edit(&w.grant, &w.admin, w.edit())
            .await
            .err(),
        Some(DeviceError::SourceChanged)
    );
    d.accessory.state.lock().await.database = database(vec![temperature()]);
    assert_eq!(d.poll(40).await.status, Err(DeviceError::SourceChanged));
    let restored = d.restore(&sealed);
    d.accessory.state.lock().await.database = database(vec![temperature(), temperature()]);
    assert_eq!(restored.discover().await, Err(DeviceError::Ambiguous));
    assert_eq!(
        restored.hold(target(Temperature).endpoint).await.err(),
        Some(DeviceError::Ambiguous)
    );
}

#[tokio::test]
async fn only_our_sole_pairing_can_be_removed_and_old_storage_cannot_restore_access() {
    let d = Device::new(vec![humidity()]).await;
    d.poll(20).await;
    let sealed = d.snapshot().await;
    d.accessory.state.lock().await.fault = Fault::RefuseList;
    assert_eq!(unpair(&d.adapter).await, Err(Error::Rejected));
    d.accessory.state.lock().await.fault = Fault::None;
    d.accessory.state.lock().await.shared = true;
    assert_eq!(unpair(&d.adapter).await, Err(Error::Shared));
    assert_eq!(d.poll(30).await.status, Ok(()));
    d.accessory.state.lock().await.shared = false;
    unpair(&d.adapter).await.unwrap();
    assert_eq!(d.accessory.state.lock().await.controller, None);
    assert_eq!(d.discover().await, Ok(None));
    assert_eq!(
        d.restore(&sealed).discover().await,
        Err(DeviceError::SourceChanged)
    );
}

#[tokio::test]
async fn lost_removal_acknowledgement_disables_local_access_without_a_retry() {
    let d = Device::new(vec![humidity()]).await;
    d.accessory.state.lock().await.fault = Fault::LoseRemoval;
    assert_eq!(unpair(&d.adapter).await, Err(Error::Uncertain));
    assert_eq!(d.accessory.state.lock().await.controller, None);
    assert_eq!(d.discover().await, Ok(None));
    assert_eq!(unpair(&d.adapter).await, Err(Error::Changed));
}

#[tokio::test]
async fn lost_final_setup_response_is_not_permission_to_try_again() {
    let peer = Accessory::new(database(vec![humidity()])).await;
    peer.state.lock().await.fault = Fault::LoseSetup;
    assert_eq!(
        admin()
            .pair(registration(), peer.connection, PIN, &key())
            .await,
        Err(Error::Uncertain)
    );
    assert!(peer.state.lock().await.controller.is_some());
}
