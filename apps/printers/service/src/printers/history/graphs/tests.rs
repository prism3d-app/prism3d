use super::*;
use axum::{http::StatusCode, response::IntoResponse};
use prism3d_contracts::observations::measurements_v1::{HistorySlice, Summary};

fn instant(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(second, 0).unwrap()
}

fn span(from: i64, to: i64) -> TimeRange {
    TimeRange::new(instant(from), instant(to)).unwrap()
}

#[test]
fn wide_buckets_show_the_exact_current_and_the_last_target_without_inventing_gaps() {
    let graph = Graph {
        latest: None,
        last_value: Finite::new(71.0),
        resolution: Some(TimeDelta::minutes(10)),
        slice: HistorySlice {
            points: vec![
                HistoryPoint::Mean {
                    over: span(0, 540),
                    summary: Summary {
                        count: 10.try_into().unwrap(),
                        mean: Finite::new(50.0).unwrap(),
                        min: Finite::new(40.0).unwrap(),
                        max: Finite::new(60.0).unwrap(),
                    },
                    resolution: Some(TimeDelta::minutes(10)),
                    last_target: Finite::new(60.0),
                },
                HistoryPoint::Mean {
                    over: span(600, 660),
                    summary: Summary {
                        count: 2.try_into().unwrap(),
                        mean: Finite::new(70.0).unwrap(),
                        min: Finite::new(69.0).unwrap(),
                        max: Finite::new(71.0).unwrap(),
                    },
                    resolution: None,
                    last_target: Finite::new(0.0),
                },
            ],
            gaps: Vec::new(),
            summary: Some(Summary {
                count: 12.try_into().unwrap(),
                mean: Finite::new(640.0 / 12.0).unwrap(),
                min: Finite::new(40.0).unwrap(),
                max: Finite::new(71.0).unwrap(),
            }),
        },
    };
    let mut view = shape(Vec::new(), 0, 1000, None);
    view.populate(graph);
    let rendered = serde_json::to_value(view).unwrap();
    assert_eq!(rendered["resolution_seconds"], 600.0);
    assert_eq!(
        rendered["stats"],
        serde_json::json!({
            "min":40.0, "max":71.0, "now":71.0, "avg":640.0/12.0
        })
    );
    assert_eq!(
        rendered["points"],
        serde_json::json!([
            {"at":0,"value":50.0,"target":60.0},
            {"at":600,"value":70.0,"target":0.0},
            {"at":661,"value":null,"target":null},
        ])
    );
}

#[test]
fn consecutive_uncovered_intervals_share_a_line_break_but_keep_their_reasons() {
    let mut view = shape(Vec::new(), 0, 600, None);
    let gaps = [
        GapReason::Expired,
        GapReason::NotCaptured,
        GapReason::Unknown,
        GapReason::Outage,
    ]
    .into_iter()
    .zip(0..)
    .map(|(reason, start)| CoverageGap {
        over: span(start * 150, (start + 1) * 150),
        reason,
    })
    .collect();
    view.populate(Graph {
        slice: HistorySlice {
            points: vec![],
            summary: None,
            gaps,
        },
        latest: None,
        last_value: None,
        resolution: None,
    });
    assert_eq!(view.stats, None);
    assert_eq!(
        view.points,
        [Point {
            at: 0,
            value: None,
            target: None
        }]
    );
    assert_eq!(
        serde_json::to_value(view).unwrap()["gaps"],
        serde_json::json!([
            {"from":0,"to":150,"reason":"expired"},
            {"from":150,"to":300,"reason":"not_captured"},
            {"from":300,"to":450,"reason":"unknown"},
            {"from":450,"to":600,"reason":"outage"},
        ])
    );
}

#[test]
fn a_refused_range_or_broken_owner_never_returns_a_successful_empty_graph() {
    for failure in [
        ReadError::PointBudget,
        ReadError::Absent,
        ReadError::Unavailable,
    ] {
        assert_eq!(
            read_error(failure).into_response().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
    assert_eq!(
        read_error(ReadError::Forbidden).into_response().status(),
        StatusCode::FORBIDDEN
    );
}
