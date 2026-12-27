use super::*;
use crate::print_archives::{PrintArchives, PrintAttempt, PrintOutcome};

const MACHINE: Uuid = Uuid::from_u128(1);
const REVISION: Uuid = Uuid::from_u128(2);

async fn bind(pool: &Pool, channel: u128, first: i64) {
    let statement = Query::insert()
        .into_table("printer_history_bindings")
        .columns([
            "printer_id",
            "connection_revision",
            "capability",
            "channel",
            "browser_key",
            "first_seconds",
            "first_nanos",
        ])
        .values_panic([
            MACHINE.into(),
            REVISION.into(),
            "temperature".into(),
            Uuid::from_u128(channel).into(),
            "bed".into(),
            first.into(),
            0.into(),
        ])
        .take();
    query_pool!(pool, statement, query_with, execute).unwrap();
}

async fn open(pool: &Pool, threshold: Threshold) -> (Jobs, PrintArchives, PrintAttempt) {
    let statement = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "connection_revision"])
        .values_panic([
            MACHINE.into(),
            "Fixture".into(),
            "printer.test".into(),
            REVISION.into(),
        ])
        .take();
    query_pool!(pool, statement, query_with, execute).unwrap();
    bind(pool, 3, 0).await;
    set_threshold(pool, threshold).await;
    let mut jobs = Jobs::new(MACHINE);
    jobs.observe(pool, &report("1", "printing", false))
        .await
        .unwrap();
    let owner = PrintArchives::new(pool.clone());
    let attempt = owner.active(MACHINE.into(), "bed").await.unwrap().unwrap();
    assert_eq!(attempt.target.machine, MACHINE.into());
    assert_eq!(attempt.target.revision, REVISION.into());
    assert_eq!(attempt.binding.series.channel, Uuid::from_u128(3).into());
    assert_eq!(owner.terminal(attempt.job, "bed").await.unwrap(), None);
    (jobs, owner, attempt)
}

#[tokio::test]
async fn a_same_name_replacement_never_inherits_the_qualified_opening() {
    let db = Database::new().await;
    let (mut jobs, owner, first) = open(&db.pool, Threshold::Acceptance).await;
    set_threshold(&db.pool, Threshold::Completion).await;
    jobs.observe(&db.pool, &report("2", "printing", true))
        .await
        .unwrap();
    let next = owner.active(MACHINE.into(), "bed").await.unwrap().unwrap();
    assert_ne!(next.job, first.job);
    assert_eq!(next.threshold, RecordingThreshold::Completion);
    let closed = owner.terminal(first.job, "bed").await.unwrap().unwrap();
    assert_eq!(closed.attempt, first);
    assert_eq!(closed.outcome, PrintOutcome::Interrupted);
    let recorded = closed.record.unwrap();
    assert_eq!(recorded.threshold, RecordingThreshold::Acceptance);
    assert_eq!(recorded.recorded_at, first.started_at);
    assert_eq!(recorded.print, first.job);
    jobs.observe(&db.pool, &report("2", "error", true))
        .await
        .unwrap();
    let failed = owner.terminal(next.job, "bed").await.unwrap().unwrap();
    assert_eq!(failed.outcome, PrintOutcome::Failed);
    assert_eq!(failed.record, None);
}

#[tokio::test]
async fn a_late_native_flow_commit_qualifies_the_interrupted_job_without_extending_it() {
    let db = Database::new().await;
    let (mut jobs, owner, first) = open(&db.pool, Threshold::FirstFlow).await;
    jobs.observe(&db.pool, &report("1", "cancelled", false))
        .await
        .unwrap();
    let cancelled = owner.terminal(first.job, "bed").await.unwrap().unwrap();
    assert_eq!(cancelled.outcome, PrintOutcome::Interrupted);
    assert_eq!(cancelled.record, None);
    jobs.observe(&db.pool, &report("1", "cancelled", true))
        .await
        .unwrap();
    let confirmed = owner.terminal(first.job, "bed").await.unwrap().unwrap();
    assert_eq!(confirmed.ended_at, cancelled.ended_at);
    assert_eq!(confirmed.record.unwrap().print, first.job);
    assert!(confirmed.record.unwrap().recorded_at >= cancelled.ended_at);
}

#[tokio::test]
async fn a_key_must_identify_one_channel_covering_the_original_opening() {
    let db = Database::new().await;
    let (mut jobs, owner, first) = open(&db.pool, Threshold::Completion).await;
    assert_eq!(owner.active(MACHINE.into(), "absent").await.unwrap(), None);
    bind(&db.pool, 4, 0).await;
    assert_eq!(owner.active(MACHINE.into(), "bed").await.unwrap(), None);
    jobs.observe(&db.pool, &report("1", "complete", false))
        .await
        .unwrap();
    assert_eq!(owner.terminal(first.job, "bed").await.unwrap(), None);
    let remove = Query::delete()
        .from_table("printer_history_bindings")
        .take();
    query_pool!(&db.pool, remove, query_with, execute).unwrap();
    bind(&db.pool, 5, first.started_at.timestamp() + 1).await;
    assert_eq!(owner.terminal(first.job, "bed").await.unwrap(), None);
    // Even a replacement with an earlier start cannot seal the old token.
    query_pool!(&db.pool, remove, query_with, execute).unwrap();
    bind(&db.pool, 6, 0).await;
    let other = owner.terminal(first.job, "bed").await.unwrap().unwrap();
    assert_eq!(
        other.attempt.binding.series.channel,
        Uuid::from_u128(6).into()
    );
    assert_eq!(owner.confirm(first, "bed").await.unwrap(), None);
}

#[tokio::test]
async fn a_second_end_is_not_a_verified_terminal_session() {
    let db = Database::new().await;
    let (mut jobs, owner, first) = open(&db.pool, Threshold::Completion).await;
    jobs.observe(&db.pool, &report("1", "complete", false))
        .await
        .unwrap();
    let finished = owner.terminal(first.job, "bed").await.unwrap().unwrap();
    assert_eq!(finished.outcome, PrintOutcome::Succeeded);
    assert_eq!(finished.record.unwrap().recorded_at, finished.ended_at);
    let event = Query::insert()
        .into_table("job_events")
        .columns(["id", "job_id", "kind", "occurred_at"])
        .values_panic([
            Uuid::from_u128(8).into(),
            Uuid::from(first.job).into(),
            "failed".into(),
            finished.ended_at.into(),
        ])
        .take();
    query_pool!(&db.pool, event, query_with, execute).unwrap();
    assert_eq!(owner.terminal(first.job, "bed").await.unwrap(), None);
}

#[tokio::test]
async fn a_missing_start_is_not_a_verified_terminal_session() {
    // A committed terminal event now has a durable replay position. Create
    // the missing-start case independently instead of deleting a correction.
    let db = Database::new().await;
    let (mut jobs, owner, first) = open(&db.pool, Threshold::Completion).await;
    jobs.observe(&db.pool, &report("1", "complete", false))
        .await
        .unwrap();
    let finished = owner.terminal(first.job, "bed").await.unwrap().unwrap();
    assert_eq!(finished.outcome, PrintOutcome::Succeeded);
    let remove = Query::delete()
        .from_table("job_events")
        .and_where(Expr::col("kind").eq("started"))
        .take();
    query_pool!(&db.pool, remove, query_with, execute).unwrap();
    assert_eq!(owner.terminal(first.job, "bed").await.unwrap(), None);
}
