//! Production Filament bindings and Host admission with two independent peers.

#[path = "../../../../../crates/contracts/tests/devices_v1/adapter.rs"]
pub mod adapter;
#[path = "../../../../../crates/contracts/tests/devices_v1/conformance.rs"]
pub mod conformance;
pub(crate) mod fixture;
#[path = "../../../../../crates/home-assistant/src/provider/tests/peer.rs"]
mod peer;
mod races;
mod safety;

use std::sync::{Arc, atomic::Ordering};

use filament_service::place_climate::{PlaceDevices, PlaceReading};
use prism3d_contracts::{
    host::{
        devices_v1::{
            Assignment, BindingEdit, Capability, DeviceError, Evidence, Freshness, SwitchState,
            Target,
        },
        identity_v1::IdentityError,
    },
    observations::measurements_v1::{Finite, PlaceId, Quality, Reading, Resource, Unit},
};
use serde_json::json;
use uuid::Uuid;

use crate::owner_sql;
use adapter::Adapter;
use conformance::{Event, Fixture, at, target};
use fixture::{Core, Workshop, host_write};
use peer::Fault;

fn dryer() -> PlaceId {
    Uuid::from_u128(30).into()
}

fn shelf() -> PlaceId {
    Uuid::from_u128(31).into()
}

fn create(role: Capability) -> BindingEdit {
    BindingEdit {
        resource: Resource::Place(dryer()),
        capability: role,
        expected: None,
        selection: Some(target(role)),
    }
}

fn detach(row: Assignment) -> BindingEdit {
    BindingEdit {
        resource: row.resource,
        capability: row.endpoint.channel.capability,
        expected: Some(row.revision),
        selection: None,
    }
}

fn available(value: f64) -> Reading {
    Reading::Available {
        value: Finite::new(value).unwrap(),
        target: None,
        quality: Quality::Measured,
    }
}

fn observed(second: i64, unit: Unit, reading: Reading, freshness: Freshness) -> PlaceReading {
    PlaceReading::Observed {
        at: at(second),
        unit,
        reading,
        freshness,
    }
}

async fn bind(workshop: &Workshop, devices: &PlaceDevices, role: Capability) -> Assignment {
    assert_eq!(
        devices.discover(&workshop.admin).await,
        Ok(Some(vec![target(role)]))
    );
    let change = devices.edit(&workshop.admin, create(role)).await.unwrap();
    assert_eq!(change.closed, None);
    let row = change.opened.unwrap();
    assert_eq!(row.resource, Resource::Place(dryer()));
    assert_eq!(row.endpoint, target(role).endpoint);
    assert_eq!(
        devices.assignment(&workshop.admin, dryer(), role).await,
        Ok(Some(row))
    );
    // Put this interval before the controlled reports from both peers.
    owner_sql!(
        &workshop.inventory.pool,
        |time| sqlx::query("update place_channels set assigned_at=$1 where revision=$2")
            .bind(time(at(10)))
            .bind(Uuid::from(row.revision)),
        execute
    )
    .unwrap();
    Assignment {
        from: at(10),
        ..row
    }
}

async fn visibility(
    workshop: &Workshop,
    devices: &PlaceDevices,
    role: Capability,
    unit: Unit,
    value: f64,
) {
    let row = bind(workshop, devices, role).await;
    for viewer in [&workshop.member, &workshop.guest] {
        assert_eq!(
            devices.current(viewer, dryer(), role).await,
            Ok(observed(20, unit, available(value), Freshness::Fresh))
        );
        assert_eq!(
            devices.assignment(viewer, dryer(), role).await,
            Err(DeviceError::Forbidden)
        );
        assert_eq!(devices.discover(viewer).await, Err(DeviceError::Forbidden));
        assert_eq!(
            devices.edit(viewer, detach(row)).await,
            Err(DeviceError::Forbidden)
        );
        assert_eq!(
            devices
                .current(viewer, shelf(), Capability::Temperature)
                .await,
            Ok(PlaceReading::Unbound)
        );
        assert_eq!(
            devices.current(viewer, shelf(), Capability::Power).await,
            Err(DeviceError::Forbidden)
        );
        assert_eq!(
            devices.current(viewer, dryer(), Capability::Switch).await,
            Err(DeviceError::Forbidden)
        );
    }
    assert_eq!(
        devices.assignment(&workshop.admin, dryer(), role).await,
        Ok(Some(row))
    );
}

#[tokio::test]
async fn viewers_get_only_the_bound_normalized_measurement_from_either_provider() {
    let workshop = Workshop::new().await;
    for (role, unit, value) in [
        (Capability::Temperature, Unit::Celsius, 20.),
        (Capability::RelativeHumidity, Unit::Percent, 48.),
        (Capability::Power, Unit::Watts, 42.),
        (Capability::Energy, Unit::KilowattHours, 1.5),
    ] {
        let core = Core::start(role).await;
        visibility(&core.workshop, &core.devices, role, unit, value).await;
        assert!(core.peer.core.lock().unwrap().handoffs().is_empty());

        let peer = Arc::new(Adapter::with_reading(
            role,
            Evidence::Measurement {
                unit,
                reading: available(value),
            },
        ));
        visibility(&workshop, &workshop.direct(peer.clone()), role, unit, value).await;
        assert!(peer.sent().is_empty());
    }
}

#[tokio::test]
async fn stale_then_outage_then_zero_are_distinct_on_both_providers() {
    let role = Capability::Power;
    let core = Core::start(role).await;
    bind(&core.workshop, &core.devices, role).await;
    let direct = Workshop::new().await;
    let peer = Arc::new(Adapter::new(role));
    let devices = direct.direct(peer.clone());
    bind(&direct, &devices, role).await;
    let ha = || core.devices.current(&core.workshop.guest, dryer(), role);
    let meter = || devices.current(&direct.guest, dryer(), role);

    core.time.store(110, Ordering::SeqCst);
    peer.0.lock().unwrap().second = 25;
    let stale = observed(20, Unit::Watts, available(42.), Freshness::Stale);
    assert_eq!(ha().await, Ok(stale));
    assert_eq!(meter().await, Ok(stale));
    core.peer.change(|core| core.fault = Fault::Disconnect);
    assert_eq!(
        core.adapter.provider().refresh().await,
        Err(DeviceError::Unavailable)
    );
    peer.event(Event::Disconnect).await;
    let outage = |at| {
        observed(
            at,
            Unit::Watts,
            Reading::Unavailable,
            Freshness::Unavailable,
        )
    };
    assert_eq!(ha().await, Ok(outage(110)));
    assert_eq!(meter().await, Ok(outage(30)));
    core.peer.change(|core| core.recover(false));
    core.adapter.provider().refresh().await.unwrap();
    peer.event(Event::LateReport).await;
    assert_eq!(ha().await, Ok(outage(110)));
    assert_eq!(meter().await, Ok(outage(30)));
    core.time.store(111, Ordering::SeqCst);
    core.peer
        .change(|core| core.states[0]["last_reported"] = json!(at(111)));
    core.adapter.provider().refresh().await.unwrap();
    peer.event(Event::Reconnect).await;
    let zero = |at| observed(at, Unit::Watts, available(0.), Freshness::Fresh);
    assert_eq!(ha().await, Ok(zero(111)));
    assert_eq!(meter().await, Ok(zero(40)));
    assert!(peer.sent().is_empty());
    assert!(core.peer.core.lock().unwrap().handoffs().is_empty());
}

#[tokio::test]
async fn an_outlet_is_not_a_place_channel_even_for_the_admin() {
    let role = Capability::Switch;
    let core = Core::start(role).await;
    let admin = &core.workshop.admin;
    assert_eq!(core.devices.discover(admin).await, Ok(Some(vec![])));
    assert_eq!(
        core.devices.edit(admin, create(role)).await,
        Err(DeviceError::Forbidden)
    );
    assert_eq!(
        core.devices.assignment(admin, dryer(), role).await,
        Err(DeviceError::Forbidden)
    );
    assert!(core.peer.core.lock().unwrap().handoffs().is_empty());
}

#[tokio::test]
async fn revoked_or_foreign_evidence_never_becomes_an_open_guest() {
    let core = Core::start(Capability::Power).await;
    let w = &core.workshop;
    let role = Capability::Power;
    let row = bind(w, &core.devices, role).await;
    let read = |caller| core.devices.current(caller, dryer(), role);
    let foreign = prism3d_host::LocalIdentity::new(w.host.clone())
        .verified_guest()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        read(&foreign).await,
        Err(DeviceError::Identity(IdentityError::NotAdmitted))
    );
    w.revoke().await;
    assert_eq!(read(&w.admin).await, Err(DeviceError::Forbidden));
    assert_eq!(
        core.devices.edit(&w.admin, detach(row)).await,
        Err(DeviceError::Forbidden)
    );
    assert_eq!(
        read(&w.guest).await,
        Ok(observed(20, Unit::Watts, available(42.), Freshness::Fresh))
    );
    host_write!(
        &w.host.pool,
        sqlx::query("update sign_in_policy set required=true")
    );
    assert_eq!(read(&w.guest).await, Err(DeviceError::Forbidden));
    assert_eq!(
        core.devices
            .current(&w.guest, shelf(), Capability::Temperature)
            .await,
        Err(DeviceError::Forbidden)
    );
    w.inventory.close().await;
    assert_eq!(read(&w.member).await, Err(DeviceError::Unavailable));
}
