//! Real WebSocket client against a disposable matter.js API simulator.

mod retirement;
mod safety;
mod server;
mod timing;

use std::{
    sync::atomic::{AtomicI64, Ordering},
    time::Duration,
};

use prism3d_contracts::{
    host::{
        devices_v1::{Authority, Evidence, PermissionHold},
        identity_v1::{
            Action, Admission, Caller, CallerAudience, IdentityError, bind_caller_audience,
        },
        source_bindings_v1::{BindingCheck, SourceBindingChecks},
    },
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use uuid::Uuid;

use super::*;
use crate::device_conformance as suite;
use server::{CODE, FABRIC, Fault, Server};
use suite::{Event, Fixture, Workshop, assignment, at, source, target, watts};

struct Admin {
    audience: CallerAudience,
    caller: Caller,
}

impl Admin {
    fn new() -> Self {
        let (issuer, audience) = bind_caller_audience();
        Self {
            audience,
            caller: issuer.issue(()),
        }
    }
}

impl Authority for Admin {
    fn hold<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async move {
            self.audience.evidence::<()>(caller)?;
            assert_eq!(action, Action::Administer);
            Ok(PermissionHold::from_guard(
                Admission::Profile(Uuid::from_u128(42).into()),
                (),
            ))
        })
    }
}

fn ids() -> Registration {
    let endpoint = target(Capability::Power).endpoint;
    Registration {
        version: source(),
        generation: endpoint.generation,
        device: endpoint.channel.device,
        channel: endpoint.channel.id,
    }
}

fn unbound() -> SourceBindingChecks<'static> {
    SourceBindingChecks {
        machines: BindingCheck::Omitted,
        filament: BindingCheck::Omitted,
    }
}

struct Device {
    adapter: Matter,
    server: Server,
    admin: Admin,
    time: Arc<AtomicI64>,
    kind: Capability,
}

fn adapter(server: &Server, time: Arc<AtomicI64>) -> Matter {
    Matter {
        controller: Controller::fixture(server.dir.path().to_owned(), Fabric(FABRIC)),
        clock: Arc::new(Clock {
            wall: Box::new(move || at(time.load(Ordering::SeqCst))),
            latest: std::sync::Mutex::new(DateTime::<Utc>::MIN_UTC),
        }),
        ..Matter::new(Fabric(FABRIC))
    }
}

impl Device {
    async fn new(kind: Capability) -> Self {
        let server = Server::new(kind).await;
        let time = Arc::new(AtomicI64::new(20));
        Self {
            adapter: adapter(&server, time.clone()),
            server,
            admin: Admin::new(),
            time,
            kind,
        }
    }

    async fn prepare(&self) -> Enrollment {
        let pairing = self
            .adapter
            .commission(&self.admin, &self.admin.caller, CODE)
            .await
            .unwrap();
        let access = if self.kind == Capability::Switch {
            Access::DedicatedOutlet
        } else {
            Access::Monitor
        };
        self.adapter
            .review(&self.admin, &self.admin.caller, pairing, 1, access)
            .await
            .unwrap()
    }

    async fn start(kind: Capability) -> Self {
        let d = Self::new(kind).await;
        let record = d.prepare().await;
        d.adapter.configure(None, ids(), record).await.unwrap();
        d.wait(|live| live.online).await;
        d
    }

    async fn wait(&self, ready: impl Fn(&Live) -> bool) {
        let guard = self.adapter.active.read().await;
        let state = &guard.as_ref().unwrap().live;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        loop {
            let live = state.lock().await;
            if ready(&live) {
                return;
            }
            assert_eq!(live.blocked, None);
            let changed = live.changed.clone();
            drop(live);
            tokio::time::timeout_at(deadline, changed.notified())
                .await
                .expect("subscriber processes the simulator event");
        }
    }

    async fn latest(&self) -> Sample {
        self.hold(target(self.kind).endpoint)
            .await
            .unwrap()
            .latest()
            .unwrap()
    }

    async fn hint(&self, second: i64) {
        let sequence = {
            let guard = self.adapter.active.read().await;
            guard.as_ref().unwrap().live.lock().await.sequence
        };
        self.time.store(second, Ordering::SeqCst);
        // Hint values must not become observations, even when well formed.
        self.server
            .event(json!({"event":"attribute_updated","data":[42,"1/144/8",56789]}));
        self.wait(|live| live.sequence > sequence).await;
    }

    async fn replace(&self, generation: bool) {
        let guard = self.adapter.active.read().await;
        let active = guard.as_ref().unwrap();
        let record = (*active.enrollment).clone();
        let old = active.registration;
        drop(guard);
        let mut next = old;
        next.version.revision = Uuid::new_v4().into();
        if generation {
            next.generation = Uuid::from_u128(60).into();
            self.adapter
                .retire(&self.admin, &self.admin.caller, old.version, unbound())
                .await
                .unwrap()
                .revoke();
        }
        self.adapter
            .configure((!generation).then_some(old.version), next, record)
            .await
            .unwrap();
        self.wait(|live| live.sequence > 0).await;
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
            Event::Disconnect => {
                self.time.store(30, Ordering::SeqCst);
                self.server
                    .event(json!({"event":"server_shutdown","data":null}));
                self.wait(|live| !live.online && !live.samples.is_empty())
                    .await;
            }
            Event::LateReport => {
                self.time.store(25, Ordering::SeqCst);
                self.server.peer.lock().unwrap().attributes["1/144/8"] = json!(77000);
                self.wait(|live| live.sequence >= 2).await;
            }
            Event::Reconnect => {
                self.time.store(40, Ordering::SeqCst);
                if self.kind == Capability::Power {
                    self.server.peer.lock().unwrap().attributes["1/144/8"] = json!(0);
                    self.hint(40).await;
                }
                self.wait(|live| live.online).await;
            }
            Event::DuplicateDiscovery => {
                self.server
                    .event(json!({"event":"node_added","data":{"node_id":42}}));
                self.wait(|live| live.blocked == Some(DeviceError::Ambiguous))
                    .await;
            }
            Event::ChangeSwitchOwner => {
                self.server.peer.lock().unwrap().attributes["0/40/18"] = json!("replacement");
            }
            Event::LoseReply => self.server.peer.lock().unwrap().fault = Some(Fault::LoseReply),
        }
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.server
            .peer
            .lock()
            .unwrap()
            .sent
            .iter()
            .map(|&state| (target(Capability::Switch), state))
            .collect()
    }
}

#[tokio::test]
async fn direct_reads_normalize_matter_units_under_shared_access_checks() {
    for (role, unit, value) in [
        (Capability::Temperature, Unit::Celsius, -10.5),
        (Capability::RelativeHumidity, Unit::Percent, 45.34),
        (Capability::Energy, Unit::KilowattHours, 1.5),
        (Capability::Power, Unit::Watts, 42.0),
    ] {
        let reading = Reading::Available {
            value: Finite::new(value).unwrap(),
            target: None,
            quality: Quality::Measured,
        };
        suite::access(
            Device::start(role).await,
            role,
            Evidence::Measurement { unit, reading },
        )
        .await;
    }
}

#[tokio::test]
async fn metering_does_not_imply_control_or_survive_identity_changes() {
    suite::meter_only(Device::start(Capability::Power).await).await;
    suite::ambiguous_discovery(Device::start(Capability::Power).await).await;
    suite::replacement(Device::start(Capability::Power).await).await;
}

#[tokio::test]
async fn reconnect_requires_a_new_verified_read() {
    suite::reconnect(Device::start(Capability::Power).await).await;
}

#[tokio::test]
async fn dedicated_plug_checks_current_ownership_and_never_retries() {
    suite::control(Device::start(Capability::Switch).await).await;
    suite::ownership(Device::start(Capability::Switch).await).await;
    suite::uncertain(Device::start(Capability::Switch).await).await;
}

#[tokio::test]
async fn pairing_is_not_access_and_only_an_admin_can_revoke_or_remove() {
    let d = Device::new(Capability::Power).await;
    let w = Workshop::new(d, assignment(Capability::Power));
    let d = &w.fixture;
    let host = w.host.as_ref();
    let denied = DeviceError::Identity(IdentityError::Forbidden);
    assert_eq!(
        d.adapter.commission(host, &w.member, CODE).await.err(),
        Some(ChangeError::Refused(denied))
    );
    assert!(!d.server.peer.lock().unwrap().joined);
    let pairing = d.adapter.commission(host, &w.admin, CODE).await.unwrap();
    assert!(d.server.peer.lock().unwrap().joined);
    let saved = serde_json::to_value(&pairing).unwrap();
    assert_eq!(
        saved,
        json!({"node_id":42,"fabric":FABRIC,"date_commissioned":"2026-01-01T00:00:00.123000"})
    );
    assert_eq!(d.discover().await, Ok(None));
    let record = d
        .adapter
        .review(host, &w.admin, pairing, 1, Access::Monitor)
        .await
        .unwrap();
    d.adapter
        .configure(None, ids(), record.clone())
        .await
        .unwrap();
    d.wait(|live| live.online).await;
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.evidence(),
        watts(42.0)
    );
    assert_eq!(
        d.adapter
            .retire(host, &w.member, source(), unbound())
            .await
            .err(),
        Some(ChangeError::Refused(denied))
    );
    assert_eq!(
        d.adapter.remove(host, &w.admin, &record).await,
        Err(ChangeError::Refused(DeviceError::SourceChanged))
    );
    d.adapter
        .retire(host, &w.admin, source(), unbound())
        .await
        .unwrap()
        .revoke();
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
    assert!(d.server.peer.lock().unwrap().joined);
    assert_eq!(
        d.adapter.remove(host, &w.viewer, &record).await,
        Err(ChangeError::Refused(denied))
    );
    d.adapter.remove(host, &w.admin, &record).await.unwrap();
    assert!(!d.server.peer.lock().unwrap().joined);
    assert_eq!(d.discover().await, Ok(None));
}
