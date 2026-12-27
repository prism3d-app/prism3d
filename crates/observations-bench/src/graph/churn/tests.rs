use super::*;
use crate::layout::{Point, Summary};

fn reading(second: i64, value: Option<i32>) -> Sample {
    Sample {
        series: 0,
        second,
        value,
    }
}

#[test]
fn late_ticks_contribute_once_beside_a_sealed_minute_without_filling_gaps() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connections::open(dir.path(), Plan::Tiered).unwrap();
    let tx = db.writer.transaction().unwrap();
    sqlite::insert(
        &tx,
        Layout::Samples,
        &[
            reading(15, Some(2)),
            reading(45, Some(4)),
            reading(605, None),
        ],
    )
    .unwrap();
    tx.commit().unwrap();
    let tx = db.maintenance.transaction().unwrap();
    assert_eq!(tier::compact(&tx, 0).unwrap(), (2, 1));
    tx.commit().unwrap();
    let tx = db.writer.transaction().unwrap();
    Batch {
        start: 90_000,
        current: vec![reading(90_015, Some(100))],
        late: vec![reading(0, Some(0)), reading(30, Some(20))],
    }
    .insert(&tx)
    .unwrap();
    tx.commit().unwrap();
    let chart = Plan::Tiered
        .probe(&db.short, Workload::Dryer, Window::Hours6, 21_600)
        .unwrap();
    assert_eq!(
        chart.points,
        [
            Point {
                series: 0,
                bin: 0,
                summary: Summary {
                    received: 4,
                    valid: 4,
                    sum: 26,
                    min: Some(0),
                    max: Some(20)
                },
            },
            Point {
                series: 0,
                bin: 2,
                summary: Summary {
                    received: 1,
                    ..Summary::default()
                },
            }
        ]
    );
}

#[test]
fn chart_audit_rejects_missing_late_extrema_and_invented_gap_points() {
    let mut charts = Charts::new(Workload::Dryer);
    charts.add(&Batch {
        start: 90_000,
        current: vec![reading(90_015, None)],
        late: vec![reading(0, Some(17)), reading(15, Some(20))],
    });
    let dir = tempfile::tempdir().unwrap();
    let mut db = Plan::Tiered.create(&dir.path().join("graph.db")).unwrap();
    let tx = db.transaction().unwrap();
    sqlite::insert(
        &tx,
        Layout::Samples,
        &[
            reading(0, Some(18)),
            reading(15, Some(19)),
            reading(90_015, None),
        ],
    )
    .unwrap();
    tx.commit().unwrap();
    let chart = |window| {
        Plan::Tiered
            .probe(&db, Workload::Dryer, window, 93_600)
            .unwrap()
    };
    assert!(matches!(
        charts.check(&chart(Window::Days7)),
        Err(Error::DifferentResults("dryer-outage"))
    ));
    db.execute("INSERT INTO graph VALUES (0, 93000, 0)", [])
        .unwrap();
    assert!(matches!(
        charts.check(&chart(Window::Hours6)),
        Err(Error::DifferentResults("dryer-outage"))
    ));
}

#[test]
fn physical_audit_rejects_uncommitted_data_beyond_the_recovered_range() {
    let dir = tempfile::tempdir().unwrap();
    let trial = Trial {
        workload: Workload::Dryer,
        plan: Plan::Tiered,
    };
    let db = trial.plan.create(&dir.path().join("graph.db")).unwrap();
    db.execute("INSERT INTO minutes VALUES (0, 3600, 2, 2, 30, 10, 20)", [])
        .unwrap();
    assert!(matches!(
        verify::retained(&db, trial, 0..0),
        Err(Error::WrongRetention("dryer-outage"))
    ));
}

#[test]
fn all_series_audit_catches_a_fabricated_reading_outside_the_charted_device() {
    let dir = tempfile::tempdir().unwrap();
    let trial = Trial {
        workload: Workload::Fleet,
        plan: Plan::Tiered,
    };
    let mut db = trial.plan.create(&dir.path().join("graph.db")).unwrap();
    let tx = db.transaction().unwrap();
    Batch::new(Workload::Fleet, 0, 0).insert(&tx).unwrap();
    tx.commit().unwrap();
    db.execute("UPDATE graph SET value=NULL WHERE series=8 AND t=10", [])
        .unwrap();
    assert!(matches!(
        verify::retained(&db, trial, 0..3600),
        Err(Error::WrongRetention("fleet"))
    ));
}
