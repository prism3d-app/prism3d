mod support;

#[path = "devices_v1/adapter.rs"]
mod adapter;
#[path = "devices_v1/conformance.rs"]
mod conformance;
#[path = "devices_v1/measurements.rs"]
mod measurements;
#[path = "devices_v1/recovery.rs"]
mod recovery;

use std::sync::atomic::Ordering;

use prism3d_contracts::{
    host::{
        devices_v1::{
            Assignment, BindingEdit, Capability, Current, DeviceError, Evidence, Freshness, Sample,
            SwitchState, VERSION,
        },
        identity_v1::IdentityError,
    },
    observations::measurements_v1::{ReadPurpose, Resource, ResourceOwner, bind_reader},
};
use uuid::Uuid;

use adapter::Adapter;
use conformance::{Event, Fixture, Workshop, assignment, at, target, watts};
use support::resolve;

fn meter() -> Adapter {
    Adapter::new(Capability::Power)
}

fn outlet() -> Adapter {
    Adapter::new(Capability::Switch)
}

#[test]
fn only_admin_discovers_or_edits() {
    resolve(conformance::access(meter(), Capability::Power, watts(42.0)));
}

#[test]
fn a_meter_offers_no_control() {
    resolve(conformance::meter_only(meter()));
}

#[test]
fn rotation_preserves_the_channel_but_replacement_never_rebinds() {
    resolve(conformance::replacement(meter()));
}

#[test]
fn duplicate_candidates_fail_closed() {
    resolve(conformance::ambiguous_discovery(meter()));
}

#[test]
fn late_reading_cannot_clear_an_outage_and_zero_is_real_recovery() {
    resolve(conformance::reconnect(meter()));
}

#[test]
fn only_an_admin_can_operate_the_exact_exclusive_switch() {
    resolve(conformance::control(outlet()));
}

#[test]
fn lost_reply_reconciles_by_read_without_resending() {
    resolve(conformance::uncertain(outlet()));
}

#[test]
fn final_ownership_change_blocks_the_wire_handoff() {
    resolve(conformance::ownership(outlet()));
}

#[test]
fn revocation_during_discovery_discards_the_catalog() {
    let w = Workshop::new(meter(), assignment(Capability::Power));
    let host = w.host.clone();
    w.fixture.0.lock().unwrap().before_snapshot = Some(Box::new(move || {
        host.revoked.store(true, Ordering::SeqCst);
    }));
    assert_eq!(
        resolve(w.devices.discover(&w.grant, &w.admin)),
        Err(DeviceError::Identity(IdentityError::NotAdmitted))
    );
}

#[test]
fn rebind_while_waiting_for_source_or_rotated_credentials_never_redirect_a_command() {
    let w = Workshop::new(outlet(), assignment(Capability::Switch));
    let reviewed = target(Capability::Switch);
    let host = w.host.clone();
    w.fixture.0.lock().unwrap().before_snapshot = Some(Box::new(move || {
        host.row.lock().unwrap().revision = Uuid::from_u128(99).into();
    }));
    assert_eq!(
        resolve(w.switch(&w.admin, reviewed)),
        Err(DeviceError::BindingChanged)
    );
    assert_eq!(w.fixture.sent(), []);

    let w = Workshop::new(outlet(), assignment(Capability::Switch));
    resolve(w.fixture.event(Event::RotateCredentials));
    resolve(w.fixture.event(Event::Reconnect));
    assert_eq!(
        resolve(w.switch(&w.admin, reviewed)),
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.fixture.sent(), []);
}

#[test]
fn registrations_audiences_and_resource_owners_are_not_interchangeable() {
    let machine = assignment(Capability::Power);
    let place = Assignment {
        resource: Resource::Place(Uuid::from_u128(9).into()),
        ..machine
    };
    let standalone = Workshop::new(meter(), place);
    let bundled = Workshop::new(meter(), machine);
    assert_eq!(VERSION, 1_u16);
    assert_eq!(
        resolve(standalone.read()).unwrap().unwrap().binding,
        place.key()
    );
    assert_eq!(
        resolve(
            standalone
                .devices
                .discover(&bundled.grant, &standalone.admin)
        ),
        Err(DeviceError::Forbidden)
    );
    assert_eq!(
        resolve(
            standalone
                .devices
                .discover(&standalone.grant, &bundled.admin)
        ),
        Err(IdentityError::NotAdmitted.into())
    );
    assert_eq!(
        resolve(
            bundled
                .devices
                .current(&bundled.grant, &bundled.viewer, place.key())
        ),
        Err(DeviceError::Forbidden)
    );
    let edit = BindingEdit {
        capability: Capability::Switch,
        selection: Some(target(Capability::Switch)),
        ..standalone.edit()
    };
    assert_eq!(
        resolve(
            standalone
                .devices
                .hold_edit(&standalone.grant, &standalone.admin, edit)
        )
        .err(),
        Some(DeviceError::Forbidden)
    );
    assert_eq!(
        place.scope().unwrap().series,
        machine.scope().unwrap().series
    );
    assert_ne!(place.scope(), machine.scope());
}

#[test]
fn absent_unavailable_and_revoked_never_substitute_for_each_other() {
    let w = Workshop::new(meter(), assignment(Capability::Power));
    w.fixture.0.lock().unwrap().configured = false;
    assert_eq!(resolve(w.devices.discover(&w.grant, &w.admin)), Ok(None));
    assert_eq!(resolve(w.read()), Err(DeviceError::SourceChanged));
    w.fixture.0.lock().unwrap().configured = true;
    let hold = resolve(w.devices.hold_edit(&w.grant, &w.admin, w.edit())).unwrap();
    assert_eq!(resolve(w.read()), Err(DeviceError::Unavailable));
    drop(hold);
    assert_eq!(
        resolve(w.read()).unwrap().unwrap().sample.evidence(),
        watts(42.0)
    );
    w.host.revoked.store(true, Ordering::SeqCst);
    assert_eq!(
        resolve(w.devices.discover(&w.grant, &w.admin)),
        Err(IdentityError::NotAdmitted.into())
    );
}

#[test]
fn a_group_edit_rejects_duplicate_slots_or_mixed_resources_and_holds_once() {
    let w = Workshop::new(meter(), assignment(Capability::Power));
    let hold = |edits| resolve(w.devices.hold_edits(&w.grant, &w.admin, edits));
    let power = w.edit();
    let detach = BindingEdit {
        capability: Capability::Switch,
        selection: None,
        ..power
    };
    assert_eq!(hold(vec![]).err(), Some(DeviceError::Unsupported));
    assert_eq!(hold(vec![power, power]).err(), Some(DeviceError::Ambiguous));
    let other = BindingEdit {
        resource: Resource::Machine(Uuid::from_u128(500).into()),
        ..detach
    };
    assert_eq!(hold(vec![power, other]).err(), Some(DeviceError::Ambiguous));
    let group = hold(vec![power, detach]).unwrap();
    assert_eq!(group.edits(), &[power, detach]);
    assert_eq!(
        group.transition(None, at(21), None),
        Err(DeviceError::Ambiguous)
    );
    assert_eq!(
        group.transition_for(Capability::Energy, None, at(21), None),
        Err(DeviceError::Unsupported)
    );
    assert_eq!(resolve(w.read()), Err(DeviceError::Unavailable));
    drop(group);
    assert_eq!(
        resolve(w.read()).unwrap().unwrap().sample.evidence(),
        watts(42.0)
    );
}

#[test]
fn a_rotation_between_fleet_reads_invalidates_the_whole_response() {
    let w = Workshop::new(meter(), assignment(Capability::Power));
    let before = resolve(w.read()).unwrap().unwrap().sample.target();
    resolve(w.fixture.event(Event::RotateCredentials));
    w.fixture.0.lock().unwrap().report(22, watts(17.0)).unwrap();
    let after = resolve(w.read()).unwrap().unwrap().sample.target();
    let fence = |targets: &[prism3d_contracts::host::devices_v1::Target]| {
        resolve(w.devices.hold_snapshot(&w.grant, &w.viewer, targets))
    };
    assert_eq!(fence(&[before]).err(), Some(DeviceError::SourceChanged));
    assert_eq!(
        fence(&[after, before]).err(),
        Some(DeviceError::SourceChanged)
    );
    let hold = fence(&[after]).unwrap();
    assert!(w.fixture.0.lock().unwrap().held);
    drop(hold);
    assert_eq!(
        resolve(w.read()).unwrap().unwrap().sample.evidence(),
        watts(17.0)
    );
}

#[test]
fn explicit_rebind_splits_intervals_even_on_the_same_series_under_the_source_hold() {
    let old = assignment(Capability::Power);
    let w = Workshop::new(meter(), old);
    let edit = resolve(w.devices.hold_edit(&w.grant, &w.admin, w.edit())).unwrap();
    let revision = Uuid::from_u128(123).into();
    let change = edit.transition(Some(old), at(20), Some(revision)).unwrap();
    let next = change.opened.unwrap();
    assert_eq!(
        next,
        Assignment {
            from: at(20),
            revision,
            ..old
        }
    );
    assert_eq!(
        change.closed,
        Some(Assignment {
            until: Some(at(20)),
            ..old
        })
    );
    let previous = change.closed.unwrap().scope().unwrap();
    assert!(previous.contains(at(19)));
    assert!(!previous.contains(at(20)));
    assert!(!next.scope().unwrap().contains(at(19)));
    assert!(next.scope().unwrap().contains(at(20)));
    *w.host.row.lock().unwrap() = next;
    assert!(w.fixture.0.lock().unwrap().held);
    drop(edit);
    assert_eq!(resolve(w.read()), Err(DeviceError::BindingChanged));
}

#[test]
fn standalone_creation_grants_only_the_new_interval_on_the_shared_meter() {
    let existing = assignment(Capability::Power);
    let place = Assignment {
        resource: Resource::Place(Uuid::from_u128(900).into()),
        revision: Uuid::from_u128(901).into(),
        from: at(18),
        ..existing
    };
    let w = Workshop::new(meter(), place);
    let request = BindingEdit {
        expected: None,
        ..w.edit()
    };
    let hold = resolve(w.devices.hold_edit(&w.grant, &w.admin, request)).unwrap();
    let change = hold.transition(None, at(18), Some(place.revision)).unwrap();
    assert_eq!(change.closed, None);
    assert_eq!(change.opened, Some(place));
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let scope = change.opened.unwrap().scope().unwrap();
    let grant = issuer.issue(scope, ReadPurpose::History).unwrap();
    let permitted = access.authorize(&grant, ReadPurpose::History).unwrap();
    assert_eq!(permitted.series, existing.scope().unwrap().series);
    assert_eq!(permitted.resource, place.resource);
    assert!(!permitted.contains(at(17)));
    assert!(permitted.contains(at(18)));
    assert!(existing.scope().unwrap().contains(at(17)));
}

#[test]
fn stale_compare_and_set_never_reopens_or_overwrites_a_role() {
    let old = assignment(Capability::Power);
    let w = Workshop::new(meter(), old);
    let mut request = w.edit();
    request.selection = Some(target(Capability::Energy));
    assert_eq!(
        resolve(w.devices.hold_edit(&w.grant, &w.admin, request)).err(),
        Some(DeviceError::Unsupported)
    );
    let edit = resolve(w.devices.hold_edit(&w.grant, &w.admin, w.edit())).unwrap();
    let revision = Some(Uuid::from_u128(123).into());
    let changed = Err(DeviceError::BindingChanged);
    assert_eq!(edit.transition(None, at(20), revision), changed);
    assert_eq!(edit.transition(Some(old), old.from, revision), changed);
    assert_eq!(
        edit.transition(Some(old), at(20), Some(old.revision)),
        changed
    );
    let closed = Assignment {
        until: Some(at(15)),
        ..old
    };
    assert_eq!(edit.transition(Some(closed), at(20), revision), changed);
    drop(edit);
    let detach = BindingEdit {
        selection: None,
        ..w.edit()
    };
    w.fixture.0.lock().unwrap().configured = false;
    let edit = resolve(w.devices.hold_edit(&w.grant, &w.admin, detach)).unwrap();
    let change = edit.transition(Some(old), at(15), None).unwrap();
    assert_eq!(change.closed, Some(closed));
    assert_eq!(change.opened, None);
}

#[test]
fn a_new_assignment_cannot_disclose_predecessor_state_or_switch_without_fresh_evidence() {
    let row = Assignment {
        from: at(21),
        ..assignment(Capability::Switch)
    };
    let w = Workshop::new(outlet(), row);
    let switch = target(Capability::Switch);
    assert_eq!(resolve(w.read()), Err(DeviceError::BindingChanged));
    w.fixture.0.lock().unwrap().second = 22;
    assert_eq!(resolve(w.read()), Ok(None));
    assert_eq!(
        resolve(w.switch(&w.admin, switch)),
        Err(DeviceError::NotFresh)
    );
    w.fixture
        .0
        .lock()
        .unwrap()
        .report(23, Evidence::Switch(Some(SwitchState::Off)))
        .unwrap();
    w.fixture.0.lock().unwrap().second = 28;
    assert_eq!(
        resolve(w.read()).unwrap().unwrap().freshness,
        Freshness::Stale
    );
    assert_eq!(
        resolve(w.switch(&w.admin, switch)),
        Err(DeviceError::NotFresh)
    );
}

#[test]
fn stale_revision_samples_are_not_freshened_by_retransmission_or_disclosed_after_rotation() {
    let w = Workshop::new(meter(), assignment(Capability::Power));
    let live = resolve(w.read()).unwrap().unwrap().sample;
    assert_eq!(Uuid::from(live.id()), Uuid::from_u128(20));
    assert_eq!(live.freshness(at(19)), Freshness::Stale);
    assert_eq!(live.freshness(at(25)), Freshness::Stale);
    let mut slot = Current::new(live.target());
    slot.update(live).unwrap();
    slot.update(live).unwrap();
    let revised = Sample::new(
        live.target(),
        Uuid::from_u128(20).into(),
        at(20),
        at(26),
        watts(42.0),
    )
    .unwrap();
    assert_eq!(slot.update(revised), Err(DeviceError::InvalidReading));
    assert_eq!(slot.latest(), Some(live));
    w.fixture.0.lock().unwrap().selected.revision = Uuid::from_u128(99).into();
    assert_eq!(resolve(w.read()), Err(DeviceError::SourceChanged));
    let mut rotated = Current::new(w.fixture.0.lock().unwrap().selected);
    assert_eq!(rotated.update(live), Err(DeviceError::SourceChanged));
    assert_eq!(rotated.latest(), None);
}
