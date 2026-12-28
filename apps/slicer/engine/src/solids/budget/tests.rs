use super::{Budget, SolidError};

#[test]
fn a_stack_cannot_retain_more_than_two_million_paths() {
    let mut budget = Budget {
        lines: 1_999_999,
        ..Budget::default()
    };
    assert_eq!(budget.path(2), Ok(()));
    assert_eq!(budget.path(2), Err(SolidError::Limit));
}

#[test]
fn a_stack_cannot_retain_more_than_sixteen_million_points() {
    let mut budget = Budget {
        vertices: 15_999_998,
        ..Budget::default()
    };
    assert_eq!(budget.path(2), Ok(()));
    assert_eq!(budget.path(2), Err(SolidError::Limit));
}

#[test]
fn a_stack_cannot_charge_more_than_256_million_units_of_fill_work() {
    let mut budget = Budget::default();
    assert_eq!(budget.charge(256_000_000), Ok(()));
    assert_eq!(budget.charge(1), Err(SolidError::Limit));
}
