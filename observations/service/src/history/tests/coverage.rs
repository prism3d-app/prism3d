use super::*;

fn gap(start: i64, end: i64, reason: GapReason) -> CoverageGap {
    CoverageGap {
        over: range(start, end),
        reason,
    }
}

#[test]
fn short_capture_breaks_split_means_but_not_the_raw_summary() {
    let rows = vec![
        row(1, 0, measured(0.0)),
        row(2, 1, measured(6.0)),
        row(3, 3, measured(10.0)),
        row(4, 4, measured(14.0)),
        row(5, 5, measured(20.0)),
    ];
    for reason in [
        GapReason::NotCaptured,
        GapReason::Unknown,
        GapReason::Expired,
    ] {
        let missing = gap(2, 3, reason);
        let slice = project(
            rows.clone(),
            range(0, 6),
            NonZeroU32::new(3).unwrap(),
            false,
            vec![missing],
        )
        .unwrap();
        assert_eq!(slice.gaps, [missing]);
        assert_eq!(
            slice.points,
            [
                HistoryPoint::Mean {
                    over: TimeRange::new(at(0), at(1) + TimeDelta::nanoseconds(1)).unwrap(),
                    summary: Summary {
                        count: 2_u64.try_into().unwrap(),
                        min: Finite::new(0.0).unwrap(),
                        max: Finite::new(6.0).unwrap(),
                        mean: Finite::new(3.0).unwrap(),
                    },
                    resolution: None,
                    last_target: None,
                },
                HistoryPoint::Mean {
                    over: TimeRange::new(at(3), at(5) + TimeDelta::nanoseconds(1)).unwrap(),
                    summary: Summary {
                        count: 3_u64.try_into().unwrap(),
                        min: Finite::new(10.0).unwrap(),
                        max: Finite::new(20.0).unwrap(),
                        mean: Finite::new(44.0 / 3.0).unwrap(),
                    },
                    resolution: None,
                    last_target: None,
                },
            ]
        );
        assert_eq!(
            slice.summary,
            Some(Summary {
                count: 5_u64.try_into().unwrap(),
                mean: Finite::new(10.0).unwrap(),
                min: Finite::new(0.0).unwrap(),
                max: Finite::new(20.0).unwrap(),
            })
        );
    }
}

#[test]
fn each_captured_run_and_each_gap_needs_a_slot() {
    let rows = vec![row(1, 1, measured(1.0)), row(2, 4, measured(2.0))];
    let gaps = vec![
        gap(2, 3, GapReason::NotCaptured),
        gap(3, 4, GapReason::Unknown),
    ];
    assert_eq!(
        project(rows, range(0, 5), NonZeroU32::new(3).unwrap(), false, gaps),
        Err(ReadError::PointBudget)
    );
}

#[test]
fn gaps_end_inherited_and_observed_outages_until_new_evidence() {
    let rows = [
        row(1, 5, Reading::Unavailable),
        row(2, 9, estimate()),
        row(3, 10, Reading::Unavailable),
    ];
    let pause = gap(2, 4, GapReason::NotCaptured);
    let unknown = gap(6, 8, GapReason::Unknown);
    let read = |budget| {
        project(
            rows.to_vec(),
            range(0, 12),
            NonZeroU32::new(budget).unwrap(),
            true,
            vec![pause, unknown],
        )
    };
    let slice = read(8).unwrap();
    assert_eq!(
        slice.gaps,
        [
            gap(0, 2, GapReason::Outage),
            pause,
            gap(5, 6, GapReason::Outage),
            unknown,
            gap(10, 12, GapReason::Outage),
        ]
    );
    assert_eq!(slice.points, rows.map(HistoryPoint::Sample));
    assert_eq!(slice.summary, None);
    assert_eq!(read(7), Err(ReadError::PointBudget));
}

#[test]
fn a_fully_uncovered_range_cannot_inherit_an_outage() {
    let gaps = vec![
        gap(0, 2, GapReason::Expired),
        gap(2, 4, GapReason::NotCaptured),
    ];
    let read = |budget| project(vec![], range(0, 4), budget, true, gaps.clone());
    assert_eq!(read(NonZeroU32::MIN), Err(ReadError::PointBudget));
    assert_eq!(
        read(NonZeroU32::new(2).unwrap()),
        Ok(HistorySlice {
            gaps,
            points: vec![],
            summary: None,
        })
    );
}

#[test]
fn a_mean_ends_at_a_gap_in_the_following_leap_second() {
    let last = DateTime::from_timestamp(59, 999_999_999).unwrap();
    let leap = DateTime::from_timestamp(59, 1_000_000_000).unwrap();
    let gap = CoverageGap {
        over: TimeRange::new(leap, at(60)).unwrap(),
        reason: GapReason::Unknown,
    };
    let mut second = row(2, 59, measured(8.0));
    second.observed_at = last;
    let slice = project(
        vec![row(1, 58, measured(2.0)), second],
        range(58, 61),
        NonZeroU32::new(2).unwrap(),
        false,
        vec![gap],
    )
    .unwrap();
    assert_eq!(
        slice.points,
        [HistoryPoint::Mean {
            over: TimeRange::new(at(58), leap).unwrap(),
            summary: Summary {
                count: 2_u64.try_into().unwrap(),
                min: Finite::new(2.0).unwrap(),
                max: Finite::new(8.0).unwrap(),
                mean: Finite::new(5.0).unwrap(),
            },
            resolution: None,
            last_target: None,
        }]
    );
}

#[test]
fn conflicting_rows_are_not_discarded_or_counted() {
    let missing = gap(2, 4, GapReason::NotCaptured);
    let before = row(1, 1, measured(5.0));
    let after = row(2, 4, measured(8.0));
    let mut other_series = after;
    other_series.series.channel = Uuid::from_u128(14).into();
    for rows in [
        vec![before, row(3, 2, measured(3.0)), after],
        vec![row(3, 3, Reading::Unavailable)],
        vec![row(3, -1, estimate())],
        vec![row(3, 5, measured(1.0))],
        vec![after, before],
        vec![before, other_series],
    ] {
        assert_eq!(
            project(rows, range(0, 5), NonZeroU32::MAX, false, vec![missing]),
            Err(ReadError::Unavailable)
        );
    }
}

#[test]
fn inconsistent_gap_evidence_is_refused_even_without_rows() {
    let missing = gap(1, 3, GapReason::NotCaptured);
    for gaps in [
        vec![missing, gap(2, 4, GapReason::Unknown)],
        vec![missing, gap(0, 1, GapReason::Expired)],
        vec![gap(-1, 1, GapReason::Expired)],
        vec![gap(4, 6, GapReason::Unknown)],
        vec![gap(1, 3, GapReason::Outage)],
    ] {
        assert_eq!(
            project(vec![], range(0, 5), NonZeroU32::MAX, false, gaps),
            Err(ReadError::Unavailable)
        );
    }
}
