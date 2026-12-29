use std::sync::Arc;

use prism3d_contracts::{
    automations_v1::{
        Destination, DestinationId, DestinationRevision, Error, Mode, Place, Revision, Rule,
        RuleId, Status, Trigger,
    },
    host::automation_access_v1::{AdminHold, GrantRevision, Profile, RunHold, bind},
};
use uuid::Uuid;

#[test]
fn only_the_attesting_host_can_reuse_a_permission_fence() {
    let (_, host) = bind();
    let (_, foreign) = bind();
    let profile = Profile(Uuid::from_u128(1));
    let grant = GrantRevision(Uuid::from_u128(2));
    let resource = Uuid::from_u128(3);
    let guard = Arc::new(());
    let admin = AdminHold::from_guard(profile, grant, guard.clone());
    assert_eq!(host.admin_guard::<Arc<()>>(&admin), Err(Error::Forbidden));
    let admin = host.attest_admin(admin);
    assert!(Arc::ptr_eq(
        host.admin_guard::<Arc<()>>(&admin).unwrap(),
        &guard
    ));
    assert_eq!(host.admin_guard::<()>(&admin), Err(Error::Forbidden));
    assert_eq!(
        foreign.admin_guard::<Arc<()>>(&admin),
        Err(Error::Forbidden)
    );
    let status = Status {
        id: RuleId(Uuid::from_u128(4)),
        revision: Revision(Uuid::from_u128(5)),
        rule: Rule {
            mode: Mode::Enabled,
            trigger: Trigger::DryingCompleted {
                place: Place(resource),
            },
            condition: None,
            notify: Destination {
                id: DestinationId(Uuid::from_u128(6)),
                revision: DestinationRevision(Uuid::from_u128(7)),
            },
        },
        problem: None,
        deadline: None,
    };
    let proof = admin.record(status.id, status.revision);
    drop(admin);
    let run = RunHold::verify(status, proof, grant, guard.clone()).unwrap();
    assert!(matches!(host.hold_run(&run), Err(Error::Forbidden)));
    let run = host.attest_run(run);
    assert!(matches!(foreign.hold_run(&run), Err(Error::Forbidden)));
    let retained = host.hold_run(&run).unwrap();
    drop(run);
    assert_eq!(Arc::strong_count(&guard), 2);
    drop(retained);
    assert_eq!(Arc::strong_count(&guard), 1);
}
