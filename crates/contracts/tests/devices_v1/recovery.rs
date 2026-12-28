use std::sync::Arc;

use prism3d_contracts::{
    automations_v1::{
        Binding, Destination, DestinationId, DestinationRevision, Machine, Metric, Mode,
        Resource as Target, Revision, Rule, RuleId, Status, Trigger,
    },
    host::{
        automation_access_v1::{AdminHold, GrantRevision, Profile, RunHold},
        devices_v1::{
            Assignment, BindingHold, BindingKey, BindingOwner, Capability, DeviceError, Operation,
            Outlet,
            recovery::{Caller, bind},
        },
        identity_v1::Admission,
    },
    observations::measurements_v1::{ReadError, ReadPurpose, Resource, ResourceOwner},
};
use uuid::Uuid;

use super::{assignment, at, resolve};

struct Shared(Assignment);

fn admin(person: u128) -> AdminHold {
    AdminHold::from_guard(
        Profile(Uuid::from_u128(person)),
        GrantRevision(Uuid::from_u128(50)),
        (),
    )
}

impl BindingOwner for Shared {
    fn hold(&self, caller: Admission, _: BindingKey) -> Operation<'_, BindingHold> {
        Box::pin(async move {
            if caller != Admission::Profile(Uuid::from_u128(12).into()) {
                return Err(DeviceError::Forbidden);
            }
            // Deliberately loose: an adapter must not follow a replacement
            // returned for the same resource or a now-closed interval.
            Ok(BindingHold::new(self.0, Outlet::ReadOnly, ()))
        })
    }
}

#[test]
fn recovery_is_bound_to_the_domain_registration_person_and_open_device_assignment() {
    let row = assignment(Capability::Power);
    let hold = admin(12);
    let register = || bind(ResourceOwner::Machines, Arc::new(Shared(row)));
    let (grant, bindings, access) = register();
    let (other, _, foreign) = register();
    let denied = Some(DeviceError::Forbidden);
    let place = BindingKey {
        resource: Resource::Place(Uuid::from_u128(6).into()),
        ..row.key()
    };
    let wrong = admin(99);
    for (proof, key) in [
        (other.admin(&hold), row.key()),
        (grant.admin(&wrong), row.key()),
        (grant.admin(&hold), place),
    ] {
        assert_eq!(
            resolve(bindings.resolve(Caller::Interactive(&proof), key)).err(),
            denied
        );
    }
    let exact =
        resolve(bindings.resolve(Caller::Interactive(&grant.admin(&hold)), row.key())).unwrap();
    let read = exact.recovery().unwrap();
    assert_eq!(
        access.authorize(&read, ReadPurpose::Recovery),
        Ok(row.scope().unwrap())
    );
    assert_eq!(
        access.authorize(&read, ReadPurpose::History),
        Err(ReadError::Forbidden)
    );
    assert_eq!(
        foreign.authorize(&read, ReadPurpose::Recovery),
        Err(ReadError::Forbidden)
    );
}

#[test]
fn mismatched_and_retired_rows_and_outlets_cannot_supply_evidence() {
    let row = assignment(Capability::Power);
    let changed = DeviceError::BindingChanged;
    for (actual, key, error) in [
        (
            Assignment {
                until: Some(at(15)),
                ..row
            },
            row.key(),
            changed,
        ),
        (
            Assignment {
                revision: Uuid::from_u128(42).into(),
                ..row
            },
            row.key(),
            changed,
        ),
        (assignment(Capability::Energy), row.key(), changed),
        (
            assignment(Capability::Switch),
            assignment(Capability::Switch).key(),
            DeviceError::Unsupported,
        ),
    ] {
        let (grant, bindings, _) = bind(ResourceOwner::Machines, Arc::new(Shared(actual)));
        let hold = admin(12);
        assert_eq!(
            resolve(bindings.resolve(Caller::Interactive(&grant.admin(&hold)), key)).err(),
            Some(error)
        );
    }
}

#[test]
fn a_background_grant_cannot_choose_another_assignment_even_for_the_same_profile() {
    let id = Uuid::from_u128;
    let status = Status {
        id: RuleId(id(1)),
        revision: Revision(id(2)),
        problem: None,
        deadline: None,
        rule: Rule {
            condition: None,
            trigger: Trigger::Reading {
                resource: Target::Printer(Machine(id(6))),
                binding: Binding(id(7)),
                metric: Metric::Watts,
                threshold: None,
            },
            mode: Mode::Enabled,
            notify: Destination {
                id: DestinationId(id(8)),
                revision: DestinationRevision(id(9)),
            },
        },
    };
    let saved = admin(12).record(status.id, status.revision);
    let hold = RunHold::verify(status, saved, GrantRevision(id(50)), ()).unwrap();
    let row = assignment(Capability::Energy);
    let (grant, bindings, _) = bind(ResourceOwner::Machines, Arc::new(Shared(row)));
    assert_eq!(
        resolve(bindings.resolve(Caller::Background(&grant, &hold), row.key())).err(),
        Some(DeviceError::Forbidden)
    );
    assert_eq!(
        BindingKey::reading(Trigger::Job {
            machine: Machine(id(6)),
            outcome: None
        }),
        None
    );
}
