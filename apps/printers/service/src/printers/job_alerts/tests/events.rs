use super::*;
use crate::printers::bambu::parse_report;

pub(super) async fn machine(pool: &Pool, camera: Option<&str>) -> Uuid {
    let id = Uuid::new_v4();
    let statement = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "protocol", "snapshot_url"])
        .values_panic([
            Expr::val(id),
            Expr::val("Bench"),
            Expr::val("bench.invalid"),
            Expr::val("bambu"),
            Expr::val(camera),
        ])
        .take();
    query_pool!(pool, statement, query_with, execute).unwrap();
    id
}

pub(super) async fn save(pool: &Pool, policy: Policy) {
    let mut tx = pool.begin().await.unwrap();
    assert!(store::save(&mut tx, policy).await.unwrap().is_some());
    tx.commit().await.unwrap();
}

fn progress(native: &str, percent: u8, state: &str, layer: u32) -> PrinterStatus {
    parse_report(&json!({"print": {
        "subtask_id": native, "gcode_state": state, "gcode_file": "same.gcode",
        "mc_percent": percent, "layer_num": layer
    }}))
}

#[tokio::test]
async fn only_the_highest_crossing_is_sent_and_regression_and_restart_do_not_backfill() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    let mut policy = store::read(pool).await.unwrap();
    policy.destinations = vec![selection(1)];
    policy.progress.milestones_enabled = true;
    policy.progress.near_end_enabled = true;
    save(pool, policy).await;
    let mut jobs = Jobs::new(printer);
    for raw in [
        progress("one", 97, "PREPARE", 3),
        progress("one", 90, "RUNNING", 0),
        progress("one", 12, "RUNNING", 1),
        progress("one", 81, "RUNNING", 3),
    ] {
        jobs.observe(pool, &raw).await.unwrap();
    }
    let provider = Arc::default();
    let sender = registration(&provider);
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    assert!(!worker::drain_one(pool, &sender).await.unwrap());
    let mut restarted = Jobs::new(printer);
    for raw in [
        progress("one", 20, "RUNNING", 4),
        progress("one", 75, "RUNNING", 5),
        progress("one", 97, "PAUSE", 6),
        progress("one", 97, "RUNNING", 6),
        progress("one", 98, "RUNNING", 7),
        progress("one", 100, "FINISH", 8),
        progress("one", 97, "RUNNING", 6),
        progress("two", 97, "RUNNING", 6),
    ] {
        restarted.observe(pool, &raw).await.unwrap();
    }
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    assert!(!worker::drain_one(pool, &sender).await.unwrap());
    let sent = provider.sent.lock().unwrap();
    assert_eq!(
        sent.iter()
            .map(|(_, _, text)| text.as_str())
            .collect::<Vec<_>>(),
        [
            "Bench reached 75%.",
            "Bench is approaching completion (95%)."
        ],
    );
    assert_ne!(sent[0].0, sent[1].0);
}

#[tokio::test]
async fn enabling_events_while_printing_does_not_backfill_thresholds_already_passed() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    let mut jobs = Jobs::new(printer);
    for percent in [0, 60] {
        jobs.observe(pool, &progress("one", percent, "RUNNING", 1))
            .await
            .unwrap();
    }
    let mut policy = store::read(pool).await.unwrap();
    assert_eq!(policy.progress.milestones, [25, 50, 75]);
    assert_eq!(policy.progress.near_end, 95);
    assert!(!policy.progress.milestones_enabled);
    policy.destinations = vec![selection(1)];
    policy.progress.milestones_enabled = true;
    save(pool, policy).await;
    for percent in [40, 70] {
        jobs.observe(pool, &progress("one", percent, "RUNNING", 2))
            .await
            .unwrap();
    }
    assert!(store::next(pool).await.unwrap().is_empty());
    jobs.observe(pool, &progress("one", 75, "RUNNING", 3))
        .await
        .unwrap();
    assert_eq!(
        store::next(pool).await.unwrap()[0].message,
        "Bench reached 75%."
    );
}

#[tokio::test]
async fn a_repeated_bambu_fault_is_normalized_and_not_sent_again_after_a_restart() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    let mut policy = store::read(pool).await.unwrap();
    policy.destinations = vec![selection(1)];
    policy.progress.bambu_error_enabled = true;
    save(pool, policy).await;
    let mut jobs = Jobs::new(printer);
    let fault = parse_report(&json!({"print": {
        "subtask_id": "one", "gcode_state": "PAUSE", "gcode_file": "untold.gcode",
        "hms": [{"attr": 0x03000100, "code": 1, "message": "raw diagnostic"}]
    }}));
    jobs.observe(pool, &fault).await.unwrap();
    let provider = Arc::default();
    let sender = registration(&provider);
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    Jobs::new(printer).observe(pool, &fault).await.unwrap();
    assert!(!worker::drain_one(pool, &sender).await.unwrap());
    let fault_event = event(pool, "error").await;
    let sent = provider.sent.lock().unwrap();
    assert_eq!(sent[0].0, fault_event);
    assert_eq!(sent[0].2, "Bench: Heater fault");
}
