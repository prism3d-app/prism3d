use super::*;
use crate::{AgeTier, GraphPolicy, PolicyError};

fn tier(age: i64, width: i64) -> AgeTier {
    AgeTier {
        after: TimeDelta::seconds(age),
        resolution: TimeDelta::seconds(width),
    }
}

#[test]
fn invalid_tier_order_and_expiry_are_not_accepted_as_a_policy() {
    for tiers in [
        vec![tier(-1, 1)],
        vec![tier(2, 1), tier(2, 2)],
        vec![tier(2, 1), tier(1, 2)],
    ] {
        assert_eq!(GraphPolicy::new(tiers, None), Err(PolicyError::Age));
    }
    for tiers in [
        vec![tier(0, 0)],
        vec![tier(0, -1)],
        vec![tier(0, 2), tier(3, 2)],
        vec![tier(1, 3), tier(2, 1)],
        vec![AgeTier {
            resolution: TimeDelta::MAX,
            ..tier(1, 1)
        }],
    ] {
        assert_eq!(GraphPolicy::new(tiers, None), Err(PolicyError::Resolution));
    }
    for (tiers, seconds) in [
        (vec![], 0),
        (vec![], -1),
        (vec![tier(5, 2)], 5),
        (vec![tier(5, 2)], 4),
    ] {
        assert_eq!(
            GraphPolicy::new(tiers, Some(TimeDelta::seconds(seconds))),
            Err(PolicyError::Retention)
        );
    }
}

#[test]
fn combining_age_buckets_preserves_measurements_lost_in_rounded_means() {
    // The two bucket means round to opposite values, but the rows sum to 3.
    let rows = vec![
        row(1, 0, measured(f64::MAX)),
        row(2, 1, measured(3.0)),
        row(3, 2, measured(f64::MIN)),
        row(4, 3, measured(0.0)),
    ];
    let policy = GraphPolicy::new(vec![tier(0, 2)], None).unwrap();
    let ages = Ages {
        policy: &policy,
        now: at(4),
    };
    let graph = super::super::project(
        rows,
        range(0, 4),
        NonZeroU32::MIN,
        false,
        vec![],
        Some(ages),
    )
    .unwrap();
    assert_eq!(graph.resolution, Some(TimeDelta::seconds(2)));
    assert_eq!(
        graph.slice.points,
        [HistoryPoint::Mean {
            over: TimeRange::new(at(0), at(3) + TimeDelta::nanoseconds(1)).unwrap(),
            summary: Summary {
                count: 4_u64.try_into().unwrap(),
                min: Finite::new(f64::MIN).unwrap(),
                max: Finite::new(f64::MAX).unwrap(),
                mean: Finite::new(0.75).unwrap(),
            },
            resolution: None,
            last_target: None,
        }]
    );
}

#[test]
fn overflowing_totals_leave_the_mean_intact_and_cancellation_recovers_small_values() {
    let high = row(1, 0, measured(f64::MAX));
    let low = row(2, 2, measured(f64::MIN));
    let tiny = row(3, 1, measured(f64::from_bits(1)));
    let graph = |rows| {
        super::super::project(rows, range(0, 3), NonZeroU32::MIN, false, vec![], None).unwrap()
    };
    let huge = graph(vec![high, high]);
    assert_eq!(huge.sum, None);
    assert_eq!(huge.slice.summary.unwrap().mean.get(), f64::MAX);
    assert_eq!(
        graph(vec![high, tiny, low]).sum,
        Finite::new(f64::from_bits(1))
    );
}
