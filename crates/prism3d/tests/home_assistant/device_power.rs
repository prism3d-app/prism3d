//! Production Machines bindings, Host session locks and authenticated Core
//! protocol, without mounting a second control route in the workshop.

#[path = "device_power/history.rs"]
mod history;
#[path = "../../../home-assistant/src/provider/tests/peer.rs"]
mod peer;

use std::{
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use axum::http::{HeaderMap, header::COOKIE};
use chrono::{DateTime, TimeDelta, Utc};
use printer_service::{database::Pool, power::PowerDevices, power_source_bindings};
use prism3d_contracts::{
    host::{
        devices_v1::{
            Assignment, Authority, BindingEdit, Capability, Channel, DeviceError, Endpoint,
            Evidence, Freshness, Operation, PermissionHold, SwitchOutcome, SwitchState, Target,
            bind_devices,
        },
        identity_v1::{Action, Admission, Caller},
        source_bindings_v1::{BindingPresence, bind_source_bindings},
    },
    machines::MachineId,
    observations::measurements_v1::{Finite, Quality, Reading, Resource, ResourceOwner, Unit},
};
use prism3d_home_assistant::HomeAssistantDevices;
use prism3d_host::LocalIdentity;
use prism3d_identity::sign_in::permissions::Access;
use serde_json::json;
use tokio::time::timeout;
use uuid::Uuid;

use super::{common, printer};
use conformance::target;
use peer::{Fault, Peer};

// The shared wire fixture starts with a report predating every assignment.
mod conformance {
    use super::*;

    pub fn at(second: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(second, 0).unwrap()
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
}

struct SessionFence(Arc<LocalIdentity>);

impl Authority for SessionFence {
    fn hold<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async move {
            let (actor, tx) = self
                .0
                .hold_actions(caller, &[action])
                .await
                .unwrap()
                .ok_or(DeviceError::Forbidden)?;
            let profile = match actor {
                Access::Admin { profile, .. } | Access::Member { profile, .. } => profile,
                Access::Guest => return Err(DeviceError::Forbidden),
            };
            Ok(PermissionHold::from_guard(
                Admission::Profile(profile.into()),
                tx,
            ))
        })
    }
}

struct Workshop {
    db: common::Database,
    identity: Arc<LocalIdentity>,
    admin: Caller,
    adapter: Arc<HomeAssistantDevices>,
    peer: Peer,
    machine: MachineId,
    power: PowerDevices,
    second: Arc<AtomicI64>,
}

fn port(
    db: &common::Database,
    identity: Arc<LocalIdentity>,
    adapter: Arc<HomeAssistantDevices>,
    second: Arc<AtomicI64>,
) -> PowerDevices {
    PowerDevices::new(
        db.pool.clone(),
        Arc::new(SessionFence(identity)),
        |authority, bindings| bind_devices(ResourceOwner::Machines, authority, adapter, bindings),
    )
    .with_fixture_clock(Arc::new(move || {
        conformance::at(second.load(Ordering::SeqCst))
    }))
}

impl Workshop {
    async fn new(kind: Capability) -> Self {
        let (db, app) = common::serve_with_database().await;
        let identity = app.state.identity;
        let cookie = common::admin_cookie(&db.host_pool, common::test_provider().id).await;
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, cookie.parse().unwrap());
        let (admin, _) = identity.verified_session(&headers).await.unwrap().unwrap();
        let peer = Peer::start(kind, "/api/websocket").await;
        assert_eq!(peer.address, format!("http://127.0.0.1:{}", peer.port));
        sqlx::query("insert into home_assistant_connection (source_id, revision, url, access_token) values ($1, $2, $3, 'fixture')")
            .bind(Uuid::from_u128(1)).bind(Uuid::from_u128(2)).bind(&peer.address)
            .execute(&db.host_pool).await.unwrap();
        let second = Arc::new(AtomicI64::new(100));
        let clock = second.clone();
        let adapter = Arc::new(
            HomeAssistantDevices::manual(db.host_store(), Uuid::from_u128(3).into())
                .with_fixture_clock(Arc::new(move || {
                    conformance::at(clock.load(Ordering::SeqCst))
                })),
        );
        let machine = printer(&db.pool).await.into();
        let power = port(&db, identity.clone(), adapter.clone(), second.clone());
        let choices = power.discover(&admin).await.unwrap().unwrap();
        assert_eq!(choices.targets().collect::<Vec<_>>(), [target(kind)]);
        Self {
            db,
            identity,
            admin,
            adapter,
            peer,
            machine,
            power,
            second,
        }
    }

    fn edit(&self, kind: Capability) -> BindingEdit {
        BindingEdit {
            resource: Resource::Machine(self.machine),
            capability: kind,
            expected: None,
            selection: Some(target(kind)),
        }
    }

    async fn bind(&self, kind: Capability) -> Assignment {
        let row = self
            .power
            .edit(&self.admin, self.edit(kind))
            .await
            .unwrap()
            .opened
            .unwrap();
        assert_eq!(self.power.current(&self.admin, row.key()).await, Ok(None));
        self.second.store(110, Ordering::SeqCst);
        self.report(row.from).await;
        row
    }

    async fn report(&self, at: DateTime<Utc>) {
        self.peer
            .change(|core| core.states[0]["last_reported"] = json!(at));
        self.adapter.refresh().await.unwrap();
    }

    async fn switch(&self, row: Assignment) -> Result<SwitchOutcome, DeviceError> {
        self.power
            .set_switch(
                &self.admin,
                row.key(),
                target(Capability::Switch),
                SwitchState::On,
            )
            .await
    }

    async fn revoke(&self) {
        sqlx::query("update profiles set access_version=access_version+1")
            .execute(&self.db.host_pool)
            .await
            .unwrap();
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.peer.core.lock().unwrap().handoffs()
    }
}

#[tokio::test]
async fn meter_only_survives_restart_without_authorizing_a_switch() {
    let w = Workshop::new(Capability::Power).await;
    let row = w.bind(Capability::Power).await;
    let restarted = port(
        &w.db,
        w.identity.clone(),
        w.adapter.clone(),
        w.second.clone(),
    );
    assert_eq!(
        restarted.key(&w.admin, w.machine, Capability::Power).await,
        Ok(Some(row.key()))
    );
    assert_eq!(
        restarted.key(&w.admin, w.machine, Capability::Switch).await,
        Ok(None)
    );
    let reading = restarted
        .current(&w.admin, row.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reading.sample.evidence(),
        Evidence::Measurement {
            unit: Unit::Watts,
            reading: Reading::Available {
                value: Finite::new(42.0).unwrap(),
                target: None,
                quality: Quality::Measured
            },
        }
    );
    assert_eq!(w.switch(row).await, Err(DeviceError::Unsupported));
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn only_admins_can_discover_edit_or_switch_while_members_can_monitor() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    let cookie = common::session_cookie(&w.db.host_pool, common::test_provider().id).await;
    let mut headers = HeaderMap::new();
    headers.insert(COOKIE, cookie.parse().unwrap());
    let (member, _) = w
        .identity
        .verified_session(&headers)
        .await
        .unwrap()
        .unwrap();
    let live = w.power.current(&member, row.key()).await.unwrap().unwrap();
    assert_eq!(
        live.sample.evidence(),
        Evidence::Switch(Some(SwitchState::Off))
    );
    assert_eq!(w.power.discover(&member).await, Err(DeviceError::Forbidden));
    let edit = BindingEdit {
        selection: None,
        expected: Some(row.revision),
        ..w.edit(Capability::Switch)
    };
    assert_eq!(
        w.power.edit(&member, edit).await,
        Err(DeviceError::Forbidden)
    );
    assert_eq!(
        w.power
            .set_switch(&member, row.key(), live.sample.target(), SwitchState::On)
            .await,
        Err(DeviceError::Forbidden)
    );
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn climate_and_unverifiable_machines_cannot_supply_power() {
    let w = Workshop::new(Capability::Temperature).await;
    assert_eq!(
        w.power
            .edit(&w.admin, w.edit(Capability::Temperature))
            .await,
        Err(DeviceError::Unsupported)
    );
    let missing = Uuid::from_u128(900).into();
    assert_eq!(
        w.power.key(&w.admin, missing, Capability::Power).await,
        Err(DeviceError::BindingChanged)
    );
    w.db.pool.close().await;
    assert_eq!(
        w.power.key(&w.admin, w.machine, Capability::Power).await,
        Err(DeviceError::Unavailable)
    );
}

#[tokio::test]
async fn legacy_and_reviewed_power_cannot_be_active_together() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    // Model a divergent restore with both identity schemes present. No
    // comparison of the display entity name with a UUID can establish safety.
    crate::machines_sql!(&w.db.pool, sqlx::query(
        "insert into printer_power_bindings (printer_id, source_id, device_id, device_name, plug_state, revision)
         values ($1, $2, 'legacy', 'Plug', 'switch.outlet', $3)")
        .bind(Uuid::from(w.machine)).bind(Uuid::from_u128(1)).bind(Uuid::from_u128(91)), execute).unwrap();
    assert_eq!(w.switch(row).await, Err(DeviceError::Ambiguous));
    let edit = BindingEdit {
        expected: Some(row.revision),
        ..w.edit(Capability::Switch)
    };
    assert_eq!(
        w.power.edit(&w.admin, edit).await,
        Err(DeviceError::Ambiguous)
    );
    let detached = w
        .power
        .edit(
            &w.admin,
            BindingEdit {
                selection: None,
                ..edit
            },
        )
        .await
        .unwrap();
    assert_eq!(detached.closed.unwrap().key(), row.key());
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn the_same_outlet_cannot_be_claimed_twice_and_rebinding_invalidates_confirmation() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    let second = printer(&w.db.pool).await.into();
    let mut edit = w.edit(Capability::Switch);
    edit.resource = Resource::Machine(second);
    assert_eq!(
        w.power.edit(&w.admin, edit).await,
        Err(DeviceError::Ambiguous)
    );
    assert_eq!(
        w.power.key(&w.admin, second, Capability::Switch).await,
        Ok(None)
    );
    assert_eq!(
        w.power.edit(&w.admin, w.edit(Capability::Switch)).await,
        Err(DeviceError::BindingChanged)
    );
    let replacement = w
        .power
        .edit(
            &w.admin,
            BindingEdit {
                expected: Some(row.revision),
                ..w.edit(Capability::Switch)
            },
        )
        .await
        .unwrap()
        .opened
        .unwrap();
    assert_ne!(row.revision, replacement.revision);
    assert_eq!(w.switch(row).await, Err(DeviceError::BindingChanged));
    assert_eq!(w.switch(replacement).await, Err(DeviceError::NotFresh));
    w.report(replacement.from).await;
    let mut old = target(Capability::Switch);
    old.revision = Uuid::from_u128(88).into();
    assert_eq!(
        w.power
            .set_switch(&w.admin, replacement.key(), old, SwitchState::On)
            .await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.switch(replacement).await, Ok(SwitchOutcome::Acknowledged));
    let after = w
        .power
        .current(&w.admin, replacement.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after.sample.evidence(),
        Evidence::Switch(Some(SwitchState::Off))
    );
    w.revoke().await;
    assert_eq!(w.switch(replacement).await, Err(DeviceError::Forbidden));
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::On)]);
}

#[tokio::test]
async fn lost_reply_requires_new_evidence_and_reconnect_never_sends() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    w.peer.change(|core| core.fault = Fault::LoseReply);
    assert_eq!(w.switch(row).await, Ok(SwitchOutcome::Uncertain));
    w.peer.change(|core| core.fault = Fault::Disconnect);
    assert_eq!(w.adapter.refresh().await, Err(DeviceError::Unavailable));
    w.peer.change(|core| core.recover(true));
    w.adapter.refresh().await.unwrap();
    assert_eq!(w.switch(row).await, Err(DeviceError::NotFresh));
    let outage = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(outage.freshness, Freshness::Unavailable);
    w.peer.change(|core| core.recover(false));
    w.second.store(120, Ordering::SeqCst);
    w.report(outage.sample.observed_at() + TimeDelta::nanoseconds(1))
        .await;
    let back = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(
        back.sample.evidence(),
        Evidence::Switch(Some(SwitchState::On))
    );
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::On)]);
}

#[tokio::test]
async fn the_freshness_deadline_is_exclusive_even_with_a_healthy_socket() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    assert_eq!(row.from, conformance::at(100));
    w.second.store(190, Ordering::SeqCst);
    let live = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(live.freshness, Freshness::Stale);
    assert_eq!(w.switch(row).await, Err(DeviceError::NotFresh));
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn changed_ownership_or_failed_authentication_cannot_operate_an_outlet() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    w.peer.change(|core| core.fault = Fault::ChangeOwner);
    assert_eq!(w.switch(row).await, Err(DeviceError::SourceChanged));
    for fault in [Fault::DuplicateRegistry, Fault::DuplicateState] {
        w.peer.change(|core| core.fault = fault);
        assert_eq!(w.adapter.refresh().await, Err(DeviceError::Ambiguous));
    }
    w.peer.change(|core| core.fault = Fault::Healthy);
    w.second.store(120, Ordering::SeqCst);
    w.report(conformance::at(120)).await;
    w.peer.change(|core| core.fault = Fault::Reject);
    assert_eq!(w.switch(row).await, Err(DeviceError::Unavailable));
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_replaced_machine_keeps_a_dormant_binding_until_explicit_detach() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    let (grant, access) = bind_source_bindings();
    let probe = power_source_bindings(w.db.pool.clone(), access);
    crate::machines_sql!(
        &w.db.pool,
        sqlx::query("update printers set connection_revision = $1").bind(Uuid::from_u128(999)),
        execute
    )
    .unwrap();
    assert_eq!(w.switch(row).await, Err(DeviceError::BindingChanged));
    assert_eq!(
        probe.binding_presence(&grant, row.endpoint.source).await,
        Ok(BindingPresence::Bound)
    );
    w.peer.change(|core| core.fault = Fault::Disconnect);
    let edit = BindingEdit {
        selection: None,
        expected: Some(row.revision),
        ..w.edit(Capability::Switch)
    };
    let closed = w.power.edit(&w.admin, edit).await.unwrap().closed.unwrap();
    assert_eq!(closed.key(), row.key());
    assert_eq!(
        probe.binding_presence(&grant, row.endpoint.source).await,
        Ok(BindingPresence::Clear)
    );
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn cancellation_during_registry_verification_prevents_the_send() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    let pause = w.peer.pause("get_states");
    tokio::select! {
        () = pause.waiting.notified() => (),
        done = w.switch(row) => panic!("premature completion: {done:?}"),
    }
    w.peer.change(|core| core.wait_at = None);
    pause.resume.notify_one();
    let edit = BindingEdit {
        expected: Some(row.revision),
        selection: None,
        ..w.edit(Capability::Switch)
    };
    let change = w.power.edit(&w.admin, edit).await.unwrap();
    assert_eq!(change.closed.unwrap().key(), row.key());
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_cancelled_command_keeps_permission_source_and_machine_locked_until_receipt() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    let pause = w.peer.pause("call_service");
    tokio::select! {
        () = pause.waiting.notified() => (),
        done = w.switch(row) => panic!("premature completion: {done:?}"),
    }
    for query in [
        sqlx::query("select * from profiles where workshop_role='admin' for update nowait"),
        sqlx::query("select * from home_assistant_connection for update nowait"),
    ] {
        let error = query.fetch_all(&w.db.host_pool).await.unwrap_err();
        assert_eq!(error.as_database_error().unwrap().code().unwrap(), "55P03");
    }
    match &w.db.pool {
        Pool::Postgres(pg) => {
            let error = sqlx::query("select id from printers for update nowait")
                .fetch_one(pg)
                .await
                .unwrap_err();
            assert_eq!(error.as_database_error().unwrap().code().unwrap(), "55P03");
        }
        Pool::Sqlite(_) => {
            let Err(error) = w.db.pool.begin_nowait().await else {
                panic!("lost Machines fence")
            };
            assert_eq!(error.as_database_error().unwrap().code().unwrap(), "5");
        }
    }
    pause.resume.notify_one();
    timeout(Duration::from_secs(5), w.revoke()).await.unwrap();
    assert_eq!(w.switch(row).await, Err(DeviceError::Forbidden));
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::On)]);
}

#[tokio::test]
async fn a_stalled_acknowledgement_times_out_without_a_retry() {
    let w = Workshop::new(Capability::Switch).await;
    let row = w.bind(Capability::Switch).await;
    let pause = w.peer.pause("call_service");
    let (outcome, ()) = tokio::join!(w.switch(row), async {
        pause.waiting.notified().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(11)).await;
    });
    tokio::time::resume();
    pause.resume.notify_one();
    assert_eq!(outcome, Ok(SwitchOutcome::Uncertain));
    assert_eq!(w.switch(row).await, Err(DeviceError::NotFresh));
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::On)]);
}
