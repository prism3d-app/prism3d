use std::sync::Arc;
use std::time::Duration;

use axum::{Json, Router, routing::get};
use chrono::TimeDelta;
use serde_json::json;
use tokio::net::TcpListener;

use super::*;
use crate::printers::{
    Changes, Protocol, Sessions, bambu, changes::Message, models, protocol::Target, prusalink,
    store::Connection,
};
use crate::test_database::Database;

struct Fixture {
    db: Database,
    printer: Connection,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_address("http://printer.test", "prusa-core-one").await
    }

    async fn with_address(address: &str, model: &str) -> Self {
        let db = Database::new().await;
        let printer = crate::printers::store::NewPrinter {
            name: "Test printer",
            location: None,
            camera_rotation: None,
            target: Target {
                address,
                username: None,
                serial: None,
                secret: None,
            },
            model: models::find(model).unwrap(),
        }
        .insert((&db.pool).into(), None, None)
        .await
        .unwrap();
        Self { db, printer }
    }

    async fn sample(&self, watcher: &mut Watcher, e: Evidence, time: DateTime<Utc>) -> bool {
        watcher.record(&self.db.pool, &self.printer, e, time).await
    }

    async fn current(&self) -> HoursReading {
        HoursStore::current(&self.db.pool, self.printer.id)
            .await
            .unwrap()
    }

    async fn historical(&self, at: DateTime<Utc>) -> HoursReading {
        HoursStore::as_of(&self.db.pool, self.printer.id, at)
            .await
            .unwrap()
    }
}

fn at(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(1_750_000_000 + second, 0).unwrap()
}

fn report(seconds: f64, jobs: i64) -> Evidence {
    Evidence::Reported(Reported::new(seconds, jobs).unwrap())
}

fn job(state: &str, id: u32, seconds: u32) -> Evidence {
    let update = prusalink::parse_status(
        &json!({
            "printer": { "state": state },
            "job": { "id": id, "time_printing": seconds, "time_remaining": 900 }
        }),
        None,
    );
    Evidence::job("prusalink", &update)
}

#[tokio::test]
async fn reported_resets_move_the_display_but_preserve_proven_progress() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    assert!(f.sample(&mut watcher, report(9_000.0, 10), at(10)).await);
    assert_eq!(f.current().await.progress_seconds, Some(0));
    assert!(f.sample(&mut watcher, report(9_030.0, 11), at(40)).await);
    // A restart has no in-memory counter. The new sample is in a different counter epoch.
    let mut restarted = Watcher::default();
    assert!(f.sample(&mut restarted, report(12.0, 1), at(70)).await);
    assert!(!f.sample(&mut restarted, report(12.0, 1), at(85)).await);
    let result = f.current().await;
    assert_eq!(result.seconds, Some(12));
    assert_eq!(result.progress_seconds, Some(30));
    assert_eq!(result.source, HoursSource::Reported);
    assert!(result.partial && result.resettable);
    assert_eq!(result.reported_at, Some(at(85)));
    assert!(f.sample(&mut restarted, report(18.0, 2), at(100)).await);
    assert_eq!(f.current().await.progress_seconds, Some(36));
}

#[tokio::test]
async fn a_decrease_in_job_count_reveals_a_reset_even_if_the_seconds_increased() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, report(120.0, 6), at(0)).await;
    f.sample(&mut watcher, report(160.0, 1), at(60)).await;
    let reading = f.current().await;
    assert_eq!(reading.seconds, Some(160));
    assert_eq!(reading.progress_seconds, Some(0));
}

#[tokio::test]
async fn read_as_of_leaves_counter_changes_and_unobserved_gaps_unallocated() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, report(120.0, 1), at(0)).await;
    f.sample(&mut watcher, report(120.0, 1), at(30)).await;
    f.sample(&mut watcher, report(170.0, 2), at(60)).await;
    f.sample(&mut watcher, Evidence::Unavailable, at(65)).await;
    f.sample(&mut watcher, report(170.0, 2), at(90)).await;
    assert_eq!(f.historical(at(-1)).await, HoursReading::default());
    assert_eq!(f.historical(at(12)).await.seconds, Some(120));
    assert_eq!(f.historical(at(45)).await, HoursReading::default());
    assert_eq!(f.historical(at(60)).await.progress_seconds, Some(50));
    assert_eq!(f.historical(at(75)).await, HoursReading::default());
    assert_eq!(f.historical(at(90)).await.seconds, Some(170));
    assert_eq!(f.historical(at(91)).await, HoursReading::default());
}

#[tokio::test]
async fn the_latest_batch_returns_only_requested_printers_with_unknown_for_missing_evidence() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, report(120.0, 1), at(0)).await;
    f.sample(&mut watcher, report(170.0, 2), at(60)).await;
    let missing = Uuid::from_u128(9);
    let mut tx = f.db.pool.read().await.unwrap();
    let rows = HoursStore::current_many(&mut tx, &[missing, f.printer.id])
        .await
        .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[&f.printer.id].seconds, Some(170));
    assert_eq!(rows[&missing], HoursReading::default());
}

#[tokio::test]
async fn an_admin_can_correct_the_raw_report_and_return_to_it_without_counting_the_edit() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, report(360.0, 3), at(0)).await;
    f.sample(&mut watcher, report(420.0, 4), at(60)).await;
    let actor = Uuid::from_u128(88);
    let mut tx = f.db.pool.begin_read_committed().await.unwrap();
    HoursStore::lock(&mut tx, f.printer.id).await.unwrap();
    let corrected = HoursStore::set_total(&mut tx, f.printer.id, 3_600, actor)
        .await
        .unwrap();
    assert_eq!(
        HoursStore::current(&mut tx, f.printer.id).await.unwrap(),
        corrected
    );
    assert_eq!(f.current().await.seconds, Some(420));
    tx.commit().await.unwrap();
    assert_eq!(corrected.source, HoursSource::Corrected);
    assert_eq!(corrected.seconds, Some(3_600));
    assert_eq!(corrected.progress_seconds, Some(60));
    assert_eq!(corrected.reported_seconds, Some(420));
    assert_eq!(corrected.baseline_by, Some(actor));
    let when = corrected.baseline_at.unwrap();
    f.sample(
        &mut watcher,
        report(440.0, 5),
        when + TimeDelta::seconds(30),
    )
    .await;
    assert_eq!(f.current().await.seconds, Some(3_600));
    assert_eq!(f.current().await.progress_seconds, Some(80));
    f.sample(
        &mut watcher,
        report(460.0, 6),
        when + TimeDelta::seconds(60),
    )
    .await;
    assert_eq!(f.current().await.seconds, Some(3_620));
    assert_eq!(f.historical(at(60)).await.seconds, Some(420));
    assert_eq!(f.historical(when).await, corrected);
    let mut tx = f.db.pool.begin_read_committed().await.unwrap();
    let resumed = HoursStore::use_reported(&mut tx, f.printer.id)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(resumed.source, HoursSource::Reported);
    assert_eq!(resumed.seconds, Some(460));
    assert_eq!(resumed.progress_seconds, Some(100));
    assert_eq!(resumed.baseline_seconds, None);
}

#[tokio::test]
async fn a_manual_start_does_not_include_unallocated_initial_job_time_or_an_estimate() {
    let f = Fixture::new().await;
    let mut tx = f.db.pool.begin_read_committed().await.unwrap();
    let reading = HoursStore::set_total(&mut tx, f.printer.id, 50_000, Uuid::from_u128(88))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut watcher = Watcher::default();
    let start = reading.baseline_at.unwrap();
    let unverifiable = prusalink::parse_status(
        &json!({
            "printer": { "state": "PRINTING" },
            "job": { "id": 1, "time_remaining": 5, "progress": 96 }
        }),
        None,
    );
    f.sample(
        &mut watcher,
        Evidence::job("prusalink", &unverifiable),
        start + TimeDelta::seconds(5),
    )
    .await;
    assert_eq!(f.current().await, reading);
    f.sample(
        &mut watcher,
        job("PRINTING", 1, 120),
        start + TimeDelta::seconds(10),
    )
    .await;
    f.sample(
        &mut watcher,
        job("STOPPED", 1, 150),
        start + TimeDelta::seconds(40),
    )
    .await;
    let current = f.current().await;
    assert_eq!(current.seconds, Some(50_030));
    assert_eq!(current.progress_seconds, Some(30));
    assert_eq!(current.source, HoursSource::Manual);
    assert!(current.partial && !current.resettable);
}

#[tokio::test]
async fn job_duration_counts_failed_and_cancelled_prints_only_once_across_restarts() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, job("PRINTING", 11, 10), at(10))
        .await;
    f.sample(&mut watcher, job("ERROR", 11, 40), at(40)).await;
    f.sample(&mut watcher, job("PRINTING", 12, 5), at(45)).await;
    f.sample(&mut watcher, job("STOPPED", 12, 20), at(60)).await;
    let mut restarted = Watcher::default();
    assert!(!f.sample(&mut restarted, job("ERROR", 11, 40), at(90)).await);
    assert!(
        !f.sample(&mut restarted, job("STOPPED", 12, 20), at(91))
            .await
    );
    assert!(
        !f.sample(&mut restarted, job("PRINTING", 11, 2), at(92))
            .await
    );
    let reading = f.current().await;
    assert_eq!(reading.seconds, Some(60));
    assert_eq!(reading.progress_seconds, Some(50));
    assert_eq!(reading.source, HoursSource::Observed);
    assert!(reading.partial && !reading.resettable);
}

#[tokio::test]
async fn an_open_native_job_recovers_its_high_water_without_charging_offline_time() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, job("PRINTING", 77, 70), at(60))
        .await;
    let mut restarted = Watcher::default();
    assert!(
        !f.sample(&mut restarted, job("PAUSED", 77, 70), at(600))
            .await
    );
    assert!(
        !f.sample(&mut restarted, job("PAUSED", 77, 40), at(700))
            .await
    );
    f.sample(&mut restarted, job("ERROR", 77, 85), at(800))
        .await;
    assert_eq!(f.current().await.seconds, Some(85));
    assert_eq!(f.historical(at(450)).await, HoursReading::default());
}

#[tokio::test]
async fn a_cancel_without_a_terminal_counter_keeps_the_last_proven_duration() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, job("PRINTING", 11, 10), at(10))
        .await;
    // Buddy may omit the job object after canceling. Remember progress between minute boundaries.
    f.sample(&mut watcher, job("PRINTING", 11, 21), at(21))
        .await;
    let terminal = prusalink::parse_status(&json!({"printer": {"state": "STOPPED"}}), None);
    f.sample(&mut watcher, Evidence::job("prusalink", &terminal), at(22))
        .await;
    assert_eq!(f.current().await.seconds, Some(21));
    assert_eq!(f.historical(at(21)).await.seconds, Some(21));
    assert_eq!(f.historical(at(22)).await, HoursReading::default());
}

#[tokio::test]
async fn a_job_discovered_after_a_gap_anchors_progress_without_discarding_its_time() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, job("PRINTING", 11, 20), at(20))
        .await;
    f.sample(&mut watcher, Evidence::Unavailable, at(21)).await;
    f.sample(&mut watcher, job("PRINTING", 12, 100), at(200))
        .await;
    assert_eq!(f.current().await.seconds, Some(120));
    assert_eq!(f.current().await.progress_seconds, Some(0));
    f.sample(&mut watcher, job("STOPPED", 12, 110), at(210))
        .await;
    assert_eq!(f.current().await.seconds, Some(130));
    assert_eq!(f.current().await.progress_seconds, Some(10));
    assert_eq!(f.historical(at(150)).await, HoursReading::default());
}

#[tokio::test]
async fn a_mid_job_manual_baseline_excludes_the_unallocated_interval_from_display_only() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    f.sample(&mut watcher, job("PRINTING", 11, 60), at(0)).await;
    f.sample(&mut watcher, job("PRINTING", 11, 70), at(10))
        .await;
    let mut tx = f.db.pool.begin_read_committed().await.unwrap();
    let baseline = HoursStore::set_total(&mut tx, f.printer.id, 600, Uuid::from_u128(88))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let start = baseline.baseline_at.unwrap();
    assert_eq!(baseline.progress_seconds, Some(10));
    f.sample(
        &mut watcher,
        job("PRINTING", 11, 85),
        start + TimeDelta::seconds(15),
    )
    .await;
    let current = f.current().await;
    assert_eq!(current.progress_seconds, Some(25));
    assert_eq!(current.seconds, Some(600));
    f.sample(
        &mut watcher,
        job("ERROR", 11, 100),
        start + TimeDelta::seconds(30),
    )
    .await;
    let current = f.current().await;
    assert_eq!(current.progress_seconds, Some(40));
    assert_eq!(current.seconds, Some(615));
}

#[tokio::test]
async fn a_retired_binding_cannot_write_a_sample() {
    let f = Fixture::new().await;
    let mut watcher = Watcher::default();
    let sample = watcher.accept(report(900.0, 3), at(0)).unwrap();
    assert!(
        !evidence::observe(&f.db.pool, f.printer.id, Uuid::from_u128(2), sample)
            .await
            .unwrap()
    );
    assert_eq!(f.current().await, HoursReading::default());
}

#[tokio::test]
async fn a_correction_requires_nonnegative_seconds_and_reported_mode_requires_an_observation() {
    let f = Fixture::new().await;
    let mut tx = f.db.pool.begin_read_committed().await.unwrap();
    assert!(matches!(
        HoursStore::set_total(&mut tx, f.printer.id, -1, Uuid::from_u128(88)).await,
        Err(HoursError::InvalidSeconds)
    ));
    assert!(matches!(
        HoursStore::use_reported(&mut tx, f.printer.id).await,
        Err(HoursError::NoReportedTotal)
    ));
    tx.commit().await.unwrap();
    assert_eq!(f.current().await, HoursReading::default());
}

#[tokio::test]
async fn unsupported_bambu_reports_cannot_turn_ambiguous_counters_into_print_hours() {
    let f = Fixture::with_address("http://printer.test", "bambu-x1c").await;
    let mut live = Protocol::Bambu.live(crate::BambuTrust::default());
    let update = bambu::parse_report(&json!({
        "print": {
            "gcode_state": "RUNNING",
            "subtask_id": "8675309",
            "mc_print_stage": 1,
            "mc_percent": 92,
            "mc_remaining_time": 6,
            "total_print_time": 125000
        }
    }));
    let evidence = live.hours(f.printer.target(), &update).await;
    assert!(!f.sample(&mut Watcher::default(), evidence, at(0)).await);
    assert_eq!(f.current().await, HoursReading::default());
}

#[tokio::test]
async fn a_moonraker_session_publishes_the_official_total_only_after_commit() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let peer = Router::new()
        .route(
            "/printer/objects/query",
            get(|| async {
                Json(json!({"result": {"status": {"print_stats": {"state": "standby"}}}}))
            }),
        )
        .route(
            "/server/history/totals",
            get(|| async {
                Json(json!({"result": {"job_totals": {
                    "total_jobs": 3,
                    "total_time": 8_000.0,
                    "total_print_time": 3_678.25
                }}}))
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, peer).await.unwrap() });
    let f = Fixture::with_address(&origin, "snapmaker-u1").await;
    let sessions = Sessions::default();
    let changes = Changes::start(f.db.pool.clone(), Arc::default(), sessions.clone())
        .await
        .unwrap();
    let mut receiver = changes.sender.subscribe();
    sessions.watch(
        reqwest::Client::new(),
        f.db.pool.clone(),
        f.printer.clone(),
        None,
    );
    let announced =
        tokio::time::timeout(Duration::from_secs(10), maintenance_notice(&mut receiver))
            .await
            .unwrap();
    assert_eq!(announced, f.printer.id);
    let total = f.current().await;
    assert_eq!(total.seconds, Some(3_678));
    assert_eq!(total.source, HoursSource::Reported);
    sessions.stop(f.printer.id);
    server.abort();
}

async fn maintenance_notice(receiver: &mut tokio::sync::broadcast::Receiver<Message>) -> Uuid {
    loop {
        if let Message::Maintenance(id) = receiver.recv().await.unwrap() {
            return id;
        }
    }
}
