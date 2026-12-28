//! Sampling, retaining and shaping a printer's history.

use std::time::Duration;

use chrono::{DateTime, Utc};
use sea_query::{Expr, ExprTrait, Query};

use super::*;
use crate::database::{query_pool, query_tx};
use crate::printers::status::Details;
use crate::printers::status::Fan;
use crate::printers::status::Readings;
use crate::printers::status::Toolhead;
use crate::printers::store::{Connection, connection};
use crate::test_database::Database;

const START: i64 = 1_000_000;

impl History {
    fn job_started(&self, id: Uuid) -> Option<i64> {
        self.active_job(id).map(|job| job.start)
    }
}

pub(super) async fn printer(pool: &Pool) -> Connection {
    let id = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address"])
        .values_panic([
            Expr::val(id),
            Expr::val("Fixture"),
            Expr::val("fixture.test"),
        ])
        .take();
    query_pool!(pool, insert, query_with, execute).unwrap();
    connection(pool, id).await.unwrap().unwrap()
}

#[tokio::test]
async fn each_saved_sample_preserves_its_own_nullable_target() {
    let db = Database::new().await;
    let printer = printer(&db.pool).await;
    let history = History::default();
    let poll = status(None, None, 219.5);
    keep(&db.pool, &printer, history.note(printer.id, &poll, START)).await;
    // A replay of the original instant must not overwrite it.
    let later = status(None, None, 200.0);
    let duplicate = History::default().note(printer.id, &later, START);
    keep(&db.pool, &printer, duplicate).await;
    let history = History::default();
    let view = history
        .series(&db.pool, printer.id, "Left", Range::Day, START)
        .await
        .unwrap();
    assert_eq!(
        view.points,
        [Point {
            at: START,
            value: Some(219.5),
            target: Some(220.0)
        }]
    );
    let view = history
        .series(&db.pool, printer.id, "bed", Range::Day, START)
        .await
        .unwrap();
    assert_eq!(view.points, [point(0, 60.0)]);
}

#[tokio::test]
async fn expiry_drops_old_rows_but_keeps_the_exact_retention_boundary() {
    let db = Database::new().await;
    let printer = printer(&db.pool).await;
    for at in [START - KEPT - 1, START - KEPT] {
        let sample = Sample {
            at,
            readings: vec![("bed".into(), 60.0, None)],
        };
        keep(&db.pool, &printer, Some(sample)).await;
    }
    let history = History::default();
    let expiry = history.note(printer.id, &PrinterStatus::unavailable(), START);
    keep(&db.pool, &printer, expiry).await;
    let kept = Query::select()
        .column("at")
        .from("readings")
        .and_where(Expr::col("printer_id").eq(printer.id))
        .take();
    let rows: Vec<DateTime<Utc>> =
        query_pool!(&db.pool, kept, query_scalar_with, fetch_all).unwrap();
    assert_eq!(rows, [DateTime::from_timestamp(START - KEPT, 0).unwrap()]);
}

#[tokio::test]
async fn a_waiting_sample_cannot_put_old_readings_back_after_a_connection_edit() {
    let db = Database::new().await;
    let old = printer(&db.pool).await;
    let sample = |at, value| {
        Some(Sample {
            at,
            readings: vec![("bed".into(), value, None)],
        })
    };
    keep(&db.pool, &old, sample(START, 65.0)).await;

    let mut edit = db.pool.begin().await.unwrap();
    let update = Query::update()
        .table("printers")
        .value("access_token", "fixture-token")
        .and_where(Expr::col("id").eq(old.id))
        .take();
    query_tx!(&mut edit, update, query_with, execute).unwrap();
    clear(&mut edit, old.id).await.unwrap();
    let mut waiting = Box::pin(keep(&db.pool, &old, sample(START + EVERY, 66.0)));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    edit.commit().await.unwrap();
    waiting.await;

    let current = connection(&db.pool, old.id).await.unwrap().unwrap();
    keep(&db.pool, &current, sample(START + 2 * EVERY, 70.0)).await;
    let view = History::default()
        .series(&db.pool, old.id, "bed", Range::Day, START + 2 * EVERY)
        .await
        .unwrap();
    assert_eq!(view.points, [point(2 * EVERY, 70.0)]);
}

#[tokio::test]
async fn a_retired_session_at_the_same_address_cannot_write_or_prune_a_replacements_graph() {
    let db = Database::new().await;
    let old = printer(&db.pool).await;
    let rotate = Query::update()
        .table("printers")
        .value("connection_revision", Uuid::new_v4())
        .and_where(Expr::col("id").eq(old.id))
        .take();
    query_pool!(&db.pool, rotate, query_with, execute).unwrap();
    let current = connection(&db.pool, old.id).await.unwrap().unwrap();
    let history = History::default();
    let sample = |at, value| {
        Some(Sample {
            at,
            readings: vec![("bed".to_owned(), value, None)],
        })
    };
    keep(&db.pool, &current, sample(START, 45.0)).await;
    keep(&db.pool, &old, sample(START + KEPT + 1, 99.0)).await;
    let view = history
        .series(&db.pool, old.id, "bed", Range::Day, START)
        .await
        .unwrap();
    assert_eq!(view.points, [point(0, 45.0)]);
}

#[tokio::test]
async fn a_reprint_does_not_inherit_the_open_journal_interval_of_the_same_filename() {
    let db = Database::new().await;
    let printer = printer(&db.pool).await;
    let started = DateTime::from_timestamp(START, 0).unwrap();
    let job = Query::insert()
        .into_table("jobs")
        .columns([
            "id",
            "printer_id",
            "observed_binding",
            "started_at",
            "name",
            "printer_job_id",
        ])
        .values_panic([
            Expr::val(Uuid::new_v4()),
            Expr::val(printer.id),
            Expr::val(printer.revision),
            Expr::val(started),
            Expr::val("benchy.gcode"),
            Expr::val("first"),
        ])
        .take();
    query_pool!(&db.pool, job, query_with, execute).unwrap();
    let history = History::default();
    let mut poll = status(Some("printing"), Some(0.0), 210.0);
    poll.job_id = Some("first".into());
    keep(
        &db.pool,
        &printer,
        history.note(printer.id, &poll, START + 5),
    )
    .await;
    let original = history
        .series(&db.pool, printer.id, "bed", Range::Print, START + 6)
        .await
        .unwrap();
    assert_eq!(original.from, START);
    poll.job_id = Some("second".into());
    keep(
        &db.pool,
        &printer,
        history.note(printer.id, &poll, START + 90),
    )
    .await;
    assert_eq!(history.job_started(printer.id), Some(START + 90));
    let reprint = history
        .series(&db.pool, printer.id, "bed", Range::Print, START + 96)
        .await
        .unwrap();
    assert_eq!(reprint.from, START + 90);
    assert_eq!(reprint.points, [point(90, 60.0)]);
}

#[tokio::test]
async fn bed_and_chamber_targets_survive_the_graph_round_trip_including_heater_off() {
    let db = Database::new().await;
    let printer = printer(&db.pool).await;
    let history = History::default();
    let mut poll = status(None, None, 200.0);
    let readings = poll.readings.as_mut().unwrap();
    readings.bed_target = Some(0.0);
    readings.chamber = Some(31.0);
    readings.chamber_target = Some(35.0);
    keep(&db.pool, &printer, history.note(printer.id, &poll, START)).await;
    for (series, value, target) in [("bed", 60.0, 0.0), ("chamber", 31.0, 35.0)] {
        let view = history
            .series(&db.pool, printer.id, series, Range::Day, START)
            .await
            .unwrap();
        assert_eq!(
            view.points,
            [Point {
                target: Some(target),
                ..point(0, value)
            }]
        );
    }
}

#[tokio::test]
async fn this_print_uses_the_journal_start_when_an_earlier_session_saw_it_first() {
    let db = Database::new().await;
    let printer = printer(&db.pool).await;
    let started = DateTime::from_timestamp(START + 60, 750_000_000).unwrap();
    let job = Query::insert()
        .into_table("jobs")
        .columns(["id", "printer_id", "started_at", "observed_binding", "name"])
        .values_panic([
            Expr::val(Uuid::new_v4()),
            Expr::val(printer.id),
            Expr::val(started),
            Expr::val(printer.revision),
            Expr::val("benchy.gcode"),
        ])
        .take();
    query_pool!(&db.pool, job, query_with, execute).unwrap();
    let now = START + 120;
    let history = History::default();
    let poll = status(Some("printing"), Some(0.0), 219.0);
    keep(&db.pool, &printer, history.note(printer.id, &poll, now)).await;
    let view = history
        .series(&db.pool, printer.id, "bed", Range::Print, now)
        .await
        .unwrap();
    assert_eq!(view.job_started, Some(START + 61));
    assert_eq!(view.from, START + 61);
    assert_eq!(view.points, [point(120, 60.0)]);
}

pub(super) fn status(job: Option<&str>, printed: Option<f64>, nozzle: f64) -> PrinterStatus {
    PrinterStatus {
        state: "ready".to_string(),
        errors: Vec::new(),
        job_state: job.map(str::to_string),
        job_name: job.map(|_| "benchy.gcode".to_string()),
        job_id: None,
        job_progress: None,
        verified_printing: false,
        print_duration: printed,
        filament_flowed: false,
        remaining_seconds: None,
        readings: Some(Readings {
            bed: Some(60.0),
            toolheads: vec![Toolhead {
                channel: Some(Uuid::from_u128(1).into()),
                label: "Left".to_string(),
                temperature: Some(nozzle),
                target: Some(220.0),
                active: true,
                nozzle: None,
            }],
            details: Details {
                fans: vec![Fan {
                    channel: Some(Uuid::from_u128(2).into()),
                    label: "Part".to_string(),
                    percent: 80.0,
                    id: None,
                }],
                ..Details::default()
            },
            ..Readings::default()
        }),
    }
}

fn sampled_at(
    history: &History,
    id: Uuid,
    polls: impl Iterator<Item = (i64, PrinterStatus)>,
) -> Vec<i64> {
    polls
        .filter_map(|(at, status)| history.note(id, &status, START + at))
        .filter(|sample| !sample.readings.is_empty())
        .map(|sample| sample.at - START)
        .collect()
}

fn point(at: i64, value: f64) -> Point {
    Point {
        at: START + at,
        value: Some(value),
        target: None,
    }
}

fn values(view: &View) -> Vec<Option<f64>> {
    view.points.iter().map(|p| p.value).collect()
}

#[test]
fn a_sample_is_taken_once_an_interval_whether_or_not_a_job_is_printing() {
    let history = History::default();
    let id = Uuid::new_v4();
    let idle = (0..120).step_by(2).map(|at| (at, status(None, None, 25.0)));
    let printing = (120..300)
        .step_by(2)
        .map(|at| (at, status(Some("printing"), Some(0.0), 200.0)));
    assert_eq!(
        sampled_at(&history, id, idle.chain(printing)),
        [0, 60, 120, 180, 240]
    );
}

#[test]
fn unknown_or_unavailable_inputs_cannot_become_idle_or_zero() {
    let mut poll = status(None, None, 0.0);
    assert_eq!(channels::phase(&poll), None);
    poll.state = "unavailable".into();
    poll.job_state = Some("standby".into());
    assert_eq!(channels::phase(&poll), None);
    assert!(channels::sample(&poll).is_empty());
    poll.state = "connected".into();
    let readings = poll.readings.as_mut().unwrap();
    readings.bed = Some(f64::NAN);
    readings.details.fans[0].percent = 101.0;
    assert_eq!(
        channels::sample(&poll),
        [("Left".to_owned(), 0.0, Some(220.0))]
    );
    let readings = poll.readings.as_mut().unwrap();
    readings.toolheads.clear();
    readings.nozzle = Some(205.0);
    assert_eq!(
        channels::sample(&poll),
        [("nozzle".to_owned(), 205.0, None)]
    );
}

#[test]
fn bambu_display_standby_only_means_idle_for_a_reported_idle_state() {
    for (state, phase) in [("UNKNOWN", None), ("IDLE", Some(Phase::Idle))] {
        let poll = crate::printers::bambu::parse_report(&serde_json::json!({
            "print": {"gcode_state": state}
        }));
        assert_eq!(poll.job_state.as_deref(), Some("standby"));
        assert_eq!(channels::phase(&poll), phase, "{state}");
    }
}

#[test]
fn prusalink_display_standby_only_means_idle_for_a_recognized_state() {
    for (state, phase) in [
        ("UNKNOWN", None),
        ("IDLE", Some(Phase::Idle)),
        ("READY", Some(Phase::Idle)),
        ("BUSY", Some(Phase::Idle)),
    ] {
        let poll = crate::printers::prusalink::parse_status(
            &serde_json::json!({"printer": {"state": state}}),
            None,
        );
        assert_eq!(poll.job_state.as_deref(), Some("standby"));
        assert_eq!(channels::phase(&poll), phase, "{state}");
    }
}

#[test]
fn capture_phase_tracks_reported_work_and_does_not_resume_a_stale_preparation_step() {
    for (state, phase) in [
        ("standby", Some(Phase::Idle)),
        ("printing", Some(Phase::Print)),
        ("paused", Some(Phase::Pause)),
        ("error", Some(Phase::Fault)),
        ("cooldown", Some(Phase::Cooldown)),
        ("unknown", None),
    ] {
        assert_eq!(channels::phase(&status(Some(state), None, 20.0)), phase);
    }
    let mut poll = status(Some("printing"), None, 20.0);
    poll.readings.as_mut().unwrap().details.preparing = Some("Levelling".into());
    assert_eq!(channels::phase(&poll), Some(Phase::Preparation));
    poll.readings.as_mut().unwrap().details.layer = Some(1);
    assert_eq!(channels::phase(&poll), Some(Phase::Print));
}

#[test]
fn a_native_id_first_seen_during_a_pause_separates_the_next_reprint() {
    let history = History::default();
    let id = Uuid::nil();
    let mut poll = status(Some("printing"), None, 200.0);
    history.note(id, &poll, START);
    poll.job_state = Some("paused".into());
    poll.job_id = Some("a".into());
    history.note(id, &poll, START + 30);
    poll.job_name = Some("updated display name".into());
    history.note(id, &poll, START + 40);
    assert_eq!(history.job_started(id), Some(START));
    poll.job_id = Some("b".into());
    history.note(id, &poll, START + 60);
    assert_eq!(history.job_started(id), Some(START + 60));
}

#[test]
fn two_duct_fans_with_the_same_browser_key_cannot_supply_one_history_line() {
    let status = crate::printers::bambu::parse_report(&serde_json::json!({
        "print": {"bed_temper": 60, "device": {"airduct": {
            "modeCur": 0, "modeList": [{"modeId": 0, "ctrl": [0x30]}],
            "parts": [{"id": 0x30, "state": 20}, {"id": 0xF0, "state": 60}]
        }}}
    }));
    let sample = History::default()
        .note(Uuid::nil(), &status, START)
        .unwrap();
    assert_eq!(sample.readings, [("bed".to_owned(), 60.0, None)]);
}

#[test]
fn a_sample_holds_every_series_the_poll_read() {
    let history = History::default();
    let sample = history
        .note(Uuid::new_v4(), &status(None, None, 25.0), START)
        .expect("a sample");
    assert_eq!(
        sample.readings,
        [
            ("Left".to_string(), 25.0, Some(220.0)),
            ("bed".to_string(), 60.0, None),
            ("fan:Part".to_string(), 80.0, None),
        ]
    );
}

#[test]
fn no_sample_is_taken_while_the_printer_does_not_answer_or_its_heaters_were_not_read() {
    let history = History::default();
    let id = Uuid::new_v4();
    let mut unread = status(None, None, 25.0);
    unread.readings = None;
    let polls = [
        (0, PrinterStatus::unavailable()),
        (60, unread),
        (120, status(None, None, 25.0)),
    ];
    assert_eq!(sampled_at(&history, id, polls.into_iter()), [120]);
}

#[test]
fn old_samples_are_deleted_once_an_interval_even_while_the_printer_does_not_answer() {
    let history = History::default();
    let id = Uuid::new_v4();
    let expiries: Vec<i64> = (0..180)
        .step_by(2)
        .filter_map(|at| history.note(id, &PrinterStatus::unavailable(), START + at))
        .inspect(|due| assert!(due.readings.is_empty()))
        .map(|due| due.at - START)
        .collect();
    assert_eq!(expiries, [0, 60, 120]);
}

#[test]
fn this_print_starts_when_the_job_did_and_ends_with_it() {
    let history = History::default();
    let id = Uuid::new_v4();
    history.note(id, &status(None, None, 25.0), START);
    history.note(
        id,
        &status(Some("printing"), Some(300.0), 220.0),
        START + 600,
    );
    history.note(id, &status(Some("paused"), Some(320.0), 220.0), START + 620);
    assert_eq!(history.job_started(id), Some(START + 300));
    assert_eq!(
        window(Range::Print, history.job_started(id), START + 620),
        START + 300
    );

    history.note(
        id,
        &status(Some("complete"), Some(330.0), 30.0),
        START + 700,
    );
    assert_eq!(history.job_started(id), None);
    assert_eq!(
        window(Range::Print, None, START + 700),
        START + 700 - 24 * 60 * 60,
        "with no job, the last day is shown"
    );
}

#[test]
fn a_job_ends_even_on_a_poll_that_did_not_read_the_heaters() {
    let history = History::default();
    let id = Uuid::new_v4();
    history.note(id, &status(Some("printing"), Some(0.0), 220.0), START);
    let mut done = status(Some("complete"), Some(100.0), 220.0);
    done.readings = None;
    history.note(id, &done, START + 100);
    assert_eq!(history.job_started(id), None);
}

#[test]
fn a_print_is_still_current_while_the_printer_does_not_answer() {
    let history = History::default();
    let id = Uuid::new_v4();
    history.note(id, &status(Some("printing"), Some(0.0), 220.0), START);
    history.note(id, &PrinterStatus::unavailable(), START + 2);
    assert_eq!(history.job_started(id), Some(START));
    history.forget(id);
    assert_eq!(history.job_started(id), None);
}

#[test]
fn each_range_reaches_back_its_own_length_and_this_print_at_most_as_far_as_samples_are_kept() {
    const HOUR: i64 = 60 * 60;
    let now = START + KEPT * 3;
    assert_eq!(now - window(Range::SixHours, None, now), 6 * HOUR);
    assert_eq!(now - window(Range::Day, None, now), 24 * HOUR);
    assert_eq!(now - window(Range::TwoDays, None, now), 48 * HOUR);
    assert_eq!(now - window(Range::Week, None, now), 7 * 24 * HOUR);
    assert_eq!(window(Range::Print, Some(now - KEPT * 2), now), now - KEPT);
}

#[test]
fn the_ranges_are_named_as_the_panel_names_them() {
    for (name, range) in [
        ("print", Range::Print),
        ("6h", Range::SixHours),
        ("24h", Range::Day),
        ("48h", Range::TwoDays),
        ("7d", Range::Week),
    ] {
        let parsed: Range = serde_json::from_value(serde_json::json!(name)).expect(name);
        assert_eq!(parsed, range);
    }
    assert!(serde_json::from_value::<Range>(serde_json::json!("day")).is_err());
}

#[test]
fn samples_further_apart_than_a_few_intervals_are_not_joined() {
    let near = shape(
        vec![point(0, 25.0), point(EVERY, 26.0)],
        START,
        START + EVERY,
        None,
    );
    assert_eq!(values(&near), [Some(25.0), Some(26.0)]);
    let far = shape(
        vec![point(0, 25.0), point(GAP + 1, 27.0)],
        START,
        START + GAP + 1,
        None,
    );
    assert_eq!(values(&far), [Some(25.0), None, Some(27.0)]);
}

#[test]
fn samples_that_stopped_well_before_now_end_in_a_gap() {
    let samples = || vec![point(0, 25.0), point(EVERY, 26.0)];
    let current = shape(samples(), START, START + EVERY + GAP, None);
    assert_eq!(values(&current), [Some(25.0), Some(26.0)]);
    let stopped = shape(samples(), START, START + EVERY + GAP + 1, None);
    assert_eq!(values(&stopped), [Some(25.0), Some(26.0), None]);
}

#[test]
fn stats_cover_every_sample_and_a_long_range_is_averaged_down_keeping_its_gaps() {
    let mut raw: Vec<Point> = (0..1000)
        .map(|step| point(step * EVERY, if step == 500 { 300.0 } else { 200.0 }))
        .collect();
    raw.retain(|p| ![START + 700 * EVERY, START + 701 * EVERY].contains(&p.at));
    let to = START + 999 * EVERY;
    let view = shape(raw, START, to, None);
    assert!(view.points.len() <= MOST_POINTS + 1);
    assert_eq!(view.points.iter().filter(|p| p.value.is_none()).count(), 1);
    let stats = view.stats.expect("stats");
    assert_eq!((stats.now, stats.min, stats.max), (200.0, 200.0, 300.0));
    assert!((stats.avg - (200.0 * 997.0 + 300.0) / 998.0).abs() < 1e-9);
}

#[test]
fn a_series_with_no_samples_has_no_stats() {
    let view = shape(Vec::new(), START, START + 60, None);
    assert!(view.points.is_empty());
    assert_eq!(view.stats, None);
}
