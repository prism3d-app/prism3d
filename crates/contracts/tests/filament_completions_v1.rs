//! External client: inventory authority and unscoped place IDs cannot open a feed.

use prism3d_contracts::{
    automations_v1::{
        Destination, DestinationId, DestinationRevision, Mode, Place, Revision, Rule, RuleId,
        Status, Trigger,
    },
    filament::completions_v1::{Error, VERSION, bind, dryer},
};
use uuid::Uuid;

#[test]
fn only_the_matching_registration_and_a_nonempty_enabled_dryer_scope_are_admissible() {
    assert_eq!(VERSION, 1);
    let (grant, verifier) = bind();
    assert_eq!(verifier.authorize(&grant), Ok(()));
    assert_eq!(verifier.authorize(&bind().0), Err(Error::Forbidden));
    let place = Place(Uuid::from_u128(5));
    let status = Status {
        id: RuleId(Uuid::from_u128(1)),
        revision: Revision(Uuid::from_u128(2)),
        rule: Rule {
            condition: None,
            mode: Mode::Enabled,
            trigger: Trigger::DryingCompleted { place },
            notify: Destination {
                id: DestinationId(Uuid::from_u128(3)),
                revision: DestinationRevision(Uuid::from_u128(4)),
            },
        },
        problem: None,
        deadline: None,
    };
    assert_eq!(dryer(status), Ok(place));
    for invalid in [
        Status {
            revision: Revision(Uuid::nil()),
            ..status
        },
        Status {
            id: RuleId(Uuid::nil()),
            ..status
        },
        Status {
            rule: Rule {
                mode: Mode::Disabled,
                ..status.rule
            },
            ..status
        },
        Status {
            rule: Rule {
                trigger: Trigger::DryingCompleted {
                    place: Place(Uuid::nil()),
                },
                ..status.rule
            },
            ..status
        },
    ] {
        assert_eq!(dryer(invalid), Err(Error::Forbidden));
    }
}
