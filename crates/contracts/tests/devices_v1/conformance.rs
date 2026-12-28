//! Reusable provider tests. Implement `Fixture` on a test wrapper forwarding
//! `Provider` to the real adapter. Each case starts with a fresh fixture.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            Assignment, Authority, BindingEdit, BindingHold, BindingKey, BindingOwner,
            BoundReading, Capability, Channel, DeviceError, DeviceGrant, Devices, Endpoint,
            Evidence, Freshness, Operation, Outlet, PermissionHold, Provider, SwitchOutcome,
            SwitchState, Target, bind_devices,
        },
        identity_v1::{
            Action, Caller, CallerAudience, CallerIssuer, IdentityError, ProfileId,
            bind_caller_audience,
        },
    },
    observations::measurements_v1::{Finite, Quality, Reading, Resource, ResourceOwner, Unit},
};
use uuid::Uuid;

/// Drive the peer or the Host, not the returned contract values.
#[derive(Clone, Copy)]
pub enum Event {
    DuplicateDiscovery,
    RotateCredentials,
    ReplaceGeneration,
    Disconnect,
    LateReport,
    Reconnect,
    LoseReply,
    ChangeSwitchOwner,
}

pub trait Fixture: Provider + Sized + 'static {
    /// Finish processing the selected fixture event before returning.
    fn event(&self, event: Event) -> impl Future<Output = ()> + Send;

    /// Physical handoffs at the simulated peer, not acknowledgements.
    fn sent(&self) -> Vec<(Target, SwitchState)>;
}

pub fn at(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(second, 0).unwrap()
}

pub fn source() -> SourceVersion {
    SourceVersion {
        source: Uuid::from_u128(1).into(),
        revision: Uuid::from_u128(2).into(),
    }
}

pub fn target(capability: Capability) -> Target {
    Target {
        endpoint: Endpoint {
            source: Uuid::from_u128(1).into(),
            generation: Uuid::from_u128(3).into(),
            channel: Channel {
                device: Uuid::from_u128(4).into(),
                capability,
                id: Uuid::from_u128(5).into(),
            },
        },
        revision: Uuid::from_u128(2).into(),
    }
}

pub fn assignment(capability: Capability) -> Assignment {
    Assignment {
        resource: Resource::Machine(Uuid::from_u128(6).into()),
        revision: Uuid::from_u128(7).into(),
        endpoint: target(capability).endpoint,
        from: at(10),
        until: None,
    }
}

const VIEWER: Uuid = Uuid::from_u128(52);

#[derive(Clone, Copy)]
pub enum Principal {
    User(ProfileId),
    Admin,
}

pub struct Host {
    issuer: CallerIssuer,
    audience: CallerAudience,
    pub revoked: AtomicBool,
    pub hidden: AtomicBool,
    pub row: Mutex<Assignment>,
    pub outlet: Mutex<Outlet>,
}

impl Authority for Host {
    fn hold<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async move {
            let actor = self.audience.evidence::<Principal>(caller)?;
            if self.revoked.load(Ordering::SeqCst) {
                return Err(IdentityError::NotAdmitted.into());
            }
            if action != Action::ViewWorkshop
                && !(action == Action::Administer && matches!(actor, Principal::Admin))
            {
                return Err(IdentityError::Forbidden.into());
            }
            let profile = match actor {
                Principal::User(profile) => *profile,
                Principal::Admin => Uuid::from_u128(50).into(),
            };
            Ok(PermissionHold::from_guard(profile, ()))
        })
    }
}

impl BindingOwner for Host {
    fn hold(&self, profile: ProfileId, _: BindingKey) -> Operation<'_, BindingHold> {
        Box::pin(async move {
            if profile == VIEWER.into() && self.hidden.load(Ordering::SeqCst) {
                return Err(DeviceError::Forbidden);
            }
            Ok(BindingHold::new(
                *self.row.lock().unwrap(),
                *self.outlet.lock().unwrap(),
                (),
            ))
        })
    }
}

pub struct Workshop<F> {
    pub fixture: Arc<F>,
    pub host: Arc<Host>,
    pub grant: DeviceGrant,
    pub devices: Devices,
    pub admin: Caller,
    pub user: Caller,
    pub viewer: Caller,
    pub key: BindingKey,
}

impl<F: Fixture> Workshop<F> {
    pub fn new(fixture: F, row: Assignment) -> Self {
        let fixture = Arc::new(fixture);
        let (issuer, audience) = bind_caller_audience();
        let host = Arc::new(Host {
            issuer,
            audience,
            revoked: false.into(),
            hidden: false.into(),
            row: Mutex::new(row),
            outlet: Mutex::new(Outlet::Exclusive),
        });
        let owner = match row.resource {
            Resource::Machine(_) => ResourceOwner::Machines,
            Resource::Place(_) => ResourceOwner::Filament,
        };
        let (grant, devices) = bind_devices(owner, host.clone(), fixture.clone(), host.clone());
        Self {
            fixture,
            admin: host.issuer.issue(Principal::Admin),
            user: host
                .issuer
                .issue(Principal::User(Uuid::from_u128(51).into())),
            viewer: host.issuer.issue(Principal::User(VIEWER.into())),
            host,
            grant,
            devices,
            key: row.key(),
        }
    }

    pub async fn read(&self) -> Result<Option<BoundReading>, DeviceError> {
        self.devices
            .current(&self.grant, &self.viewer, self.key)
            .await
    }

    pub async fn switch(
        &self,
        actor: &Caller,
        target: Target,
    ) -> Result<SwitchOutcome, DeviceError> {
        self.devices
            .set_switch(&self.grant, actor, self.key, target, SwitchState::On)
            .await
    }

    pub fn edit(&self) -> BindingEdit {
        BindingEdit {
            resource: self.key.resource,
            capability: self.key.capability,
            expected: Some(self.key.revision),
            selection: Some(target(self.key.capability)),
        }
    }
}

/// One read-only sensor with independently specified normalized evidence.
pub async fn access(fixture: impl Fixture, capability: Capability, expected: Evidence) {
    let w = Workshop::new(fixture, assignment(capability));
    let denied = DeviceError::Identity(IdentityError::Forbidden);
    for actor in [&w.viewer, &w.user] {
        assert_eq!(w.devices.discover(&w.grant, actor).await, Err(denied));
        assert_eq!(
            w.devices.hold_edit(&w.grant, actor, w.edit()).await.err(),
            Some(denied)
        );
    }
    let catalog = w
        .devices
        .discover(&w.grant, &w.admin)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(catalog.targets().collect::<Vec<_>>(), [target(capability)]);
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(live.binding, w.key);
    assert_eq!(live.sample.evidence(), expected);
    assert_eq!(live.freshness, Freshness::Fresh);
    assert_eq!(
        w.devices.current(&w.grant, &w.user, w.key).await,
        Ok(Some(live))
    );
    lost_access(&w).await;
}

async fn lost_access(w: &Workshop<impl Fixture>) {
    w.host.hidden.store(true, Ordering::SeqCst);
    assert_eq!(w.read().await, Err(DeviceError::Forbidden));
    let visible = w
        .devices
        .current(&w.grant, &w.user, w.key)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(visible.binding, w.key);
    w.host.revoked.store(true, Ordering::SeqCst);
    let revoked = DeviceError::Identity(IdentityError::NotAdmitted);
    assert_eq!(w.read().await, Err(revoked));
    assert_eq!(
        w.devices
            .hold_edit(&w.grant, &w.admin, w.edit())
            .await
            .err(),
        Some(revoked)
    );
    assert_eq!(w.fixture.sent(), []);
}

pub async fn meter_only(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Power));
    assert_eq!(
        w.switch(&w.admin, target(Capability::Power)).await,
        Err(DeviceError::Unsupported)
    );
    let mut invented = w.edit();
    invented.capability = Capability::Switch;
    invented.selection = Some(target(Capability::Switch));
    assert_eq!(
        w.devices
            .hold_edit(&w.grant, &w.admin, invented)
            .await
            .err(),
        Some(DeviceError::SourceChanged)
    );
    assert_eq!(w.fixture.sent(), []);
}

/// Rotation invalidates discovery but not series; replacement invalidates both.
pub async fn replacement(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Power));
    let edit = w.edit();
    let changed = Some(DeviceError::SourceChanged);
    let mut foreign = target(Capability::Power);
    foreign.endpoint.source = Uuid::from_u128(100).into();
    let wrong = BindingEdit {
        selection: Some(foreign),
        ..edit
    };
    assert_eq!(
        w.devices.hold_edit(&w.grant, &w.admin, wrong).await.err(),
        changed
    );
    w.fixture.event(Event::RotateCredentials).await;
    assert_eq!(
        w.devices.hold_edit(&w.grant, &w.admin, edit).await.err(),
        changed
    );
    assert_eq!(w.read().await, Ok(None));
    w.fixture.event(Event::Reconnect).await;
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(
        live.sample.target().endpoint,
        target(Capability::Power).endpoint
    );
    assert_ne!(live.sample.target().revision, source().revision);
    w.fixture.event(Event::ReplaceGeneration).await;
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
    let old = BindingEdit {
        selection: Some(live.sample.target()),
        ..edit
    };
    assert_eq!(
        w.devices.hold_edit(&w.grant, &w.admin, old).await.err(),
        changed
    );
}

pub async fn ambiguous_discovery(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Power));
    w.fixture.event(Event::DuplicateDiscovery).await;
    assert_eq!(
        w.devices.discover(&w.grant, &w.admin).await,
        Err(DeviceError::Ambiguous)
    );
    assert_eq!(
        w.devices
            .hold_edit(&w.grant, &w.admin, w.edit())
            .await
            .err(),
        Some(DeviceError::Ambiguous)
    );
}

pub fn watts(value: f64) -> Evidence {
    Evidence::Measurement {
        unit: Unit::Watts,
        reading: Reading::Available {
            value: Finite::new(value).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    }
}

/// Disconnect is an explicit outage. A delayed report cannot clear it.
pub async fn reconnect(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Power));
    w.fixture.event(Event::Disconnect).await;
    let gap = w.read().await.unwrap().unwrap();
    assert_eq!(gap.freshness, Freshness::Unavailable);
    assert_eq!(gap.sample.observed_at(), at(30));
    assert_eq!(
        gap.sample.evidence(),
        Evidence::Measurement {
            unit: Unit::Watts,
            reading: Reading::Unavailable
        }
    );
    w.fixture.event(Event::LateReport).await;
    assert_eq!(w.read().await, Ok(Some(gap)));
    w.fixture.event(Event::Reconnect).await;
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(live.sample.target(), target(Capability::Power));
    assert_eq!(live.sample.observed_at(), at(40));
    assert_eq!(live.sample.evidence(), watts(0.0));
    assert_eq!(live.freshness, Freshness::Fresh);
    assert_eq!(w.fixture.sent(), []);
}

/// Start with an off switch; a command receipt is not a state observation.
pub async fn control(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Switch));
    let switch = target(Capability::Switch);
    let off = w.read().await.unwrap().unwrap();
    assert_eq!(
        off.sample.evidence(),
        Evidence::Switch(Some(SwitchState::Off))
    );
    for actor in [&w.viewer, &w.user] {
        assert_eq!(
            w.switch(actor, switch).await,
            Err(IdentityError::Forbidden.into())
        );
    }
    *w.host.outlet.lock().unwrap() = Outlet::ReadOnly;
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Err(DeviceError::Ambiguous)
    );
    *w.host.outlet.lock().unwrap() = Outlet::Exclusive;
    let mut wrong = switch;
    wrong.endpoint.channel.device = Uuid::from_u128(500).into();
    assert_eq!(
        w.switch(&w.admin, wrong).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.fixture.sent(), []);
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Ok(SwitchOutcome::Acknowledged)
    );
    assert_eq!(w.read().await, Ok(Some(off)));
    w.host.revoked.store(true, Ordering::SeqCst);
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Err(IdentityError::NotAdmitted.into())
    );
    assert_eq!(w.fixture.sent(), [(switch, SwitchState::On)]);
}

pub async fn uncertain(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Switch));
    let switch = target(Capability::Switch);
    w.fixture.event(Event::LoseReply).await;
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Ok(SwitchOutcome::Uncertain)
    );
    w.fixture.event(Event::Disconnect).await;
    assert_eq!(w.switch(&w.admin, switch).await, Err(DeviceError::NotFresh));
    w.fixture.event(Event::Reconnect).await;
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(
        live.sample.evidence(),
        Evidence::Switch(Some(SwitchState::On))
    );
    assert_eq!(w.fixture.sent(), [(switch, SwitchState::On)]);
}

pub async fn ownership(fixture: impl Fixture) {
    let w = Workshop::new(fixture, assignment(Capability::Switch));
    w.fixture.event(Event::ChangeSwitchOwner).await;
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.fixture.sent(), []);
}
