//! The live detector still consumes its local inbox, not Observations cursors.
//! Exercise it with exactly the projection sequence used to size that log.

use super::*;
use fixture::Sample;
use sqlx::types::Json;
use std::time::Instant;
use test_support::dryer_trace as trace;

fn samples() -> Vec<Sample> {
    let mut samples = Vec::new();
    for row in trace::projections() {
        let at = row.second - trace::END;
        if let Some(kwh) = row.kwh {
            samples.push(Kwh(at, kwh));
        }
        samples.push(match row.watts {
            Some(watts) => Watts(at, watts),
            None => Unavailable(at),
        });
    }
    samples
}

async fn pending(dryer: &Dryer) -> i64 {
    crate::owner_sql!(
        &dryer.service.pool,
        sqlx::query_scalar("select count(*) from dryer_samples"),
        fetch_one
    )
    .unwrap()
}

async fn drained(dryer: &Dryer) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while pending(dryer).await != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the worker commits the pending trace");
}

async fn assert_checkpoint(dryer: &Dryer, second: i64) {
    let (Json(detector), meter): (Json<Value>, uuid::Uuid) = crate::owner_sql!(
        &dryer.service.pool,
        sqlx::query_as(
            "select detector, revision from dryer_settings join dryer_meters using (place_id)",
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(detector["last"], json!([dryer.at(second), meter]));
    assert_eq!(detector["phase"], "Idle");
}

async fn fail_spool_commit(dryer: &Dryer, backlog: &[Sample]) {
    let pool = &dryer.service.pool;
    crate::owner_sql!(
        pool,
        sqlx::query("alter table drying_entry_spools rename to offline_links"),
        execute
    )
    .unwrap();
    dryer.publish(backlog).await;
    // Saving settings synchronously runs the same pending drain as the worker.
    // The link insert must fail after session creation, before progress commits.
    let (status, _) = dryer
        .service
        .send(Method::PUT, &dryer.path, Some(config()))
        .await;
    assert_eq!(status, 500);
    assert_eq!(pending(dryer).await, 6409);
    assert_checkpoint(dryer, -trace::END).await;
    let counts: (i64, i64) = crate::owner_sql!(
        pool,
        sqlx::query_as(
            "select (select count(*) from dryer_sessions), (select count(*) from drying_entries)"
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(counts, (0, 0));
    crate::owner_sql!(
        pool,
        sqlx::query("alter table offline_links rename to drying_entry_spools"),
        execute
    )
    .unwrap();
}

fn check_sessions(dryer: &Dryer, spool: &str, sessions: &[Value]) {
    let [recorded, brief, long] = sessions else {
        panic!("expected two interruptions and one completed run: {sessions:?}");
    };
    for (review, start, last) in [(long, -3660, -3600), (brief, -1215, -1195)] {
        assert_eq!(review["status"], "review");
        assert_eq!(review["reason"], "interrupted");
        assert_eq!(review["started_at"], json!(dryer.at(start)));
        assert_eq!(review["last_reading"], json!(dryer.at(last)));
        assert_eq!(review["ended_at"], Value::Null);
    }
    assert_eq!(recorded["status"], "recorded");
    assert_eq!(recorded["started_at"], json!(dryer.at(-1125)));
    assert_eq!(recorded["ended_at"], json!(dryer.at(-765)));
    assert_eq!(recorded["peak_watts"], 85.5);
    assert_eq!(recorded["energy_kwh"], 0.125);
    assert_eq!(recorded["spools"], dryer.visits(spool, -1125, -765));
}

#[tokio::test]
#[ignore = "opt-in 25-hour detector rollback and recovery trial"]
async fn failed_spool_commit_replays_from_the_last_meter_checkpoint_once() {
    let dryer = Dryer::new(support::service().await).await;
    let spool = dryer.spool(Some(&dryer.code)).await;
    dryer.enable_at(-trace::END).await;
    let samples = samples();
    let (checkpoint, backlog) = samples.split_at(2);
    dryer.publish(checkpoint).await;
    drained(&dryer).await;
    assert_checkpoint(&dryer, -trace::END).await;

    fail_spool_commit(&dryer, backlog).await;
    let start = Instant::now();
    drained(&dryer).await;
    println!("drain_wait_ms={:.3}", start.elapsed().as_secs_f64() * 1e3);
    assert_checkpoint(&dryer, 0).await;
    let sessions = dryer.sessions().await;
    check_sessions(&dryer, &spool, &sessions);
    let history = dryer.history(&spool).await;
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["automatic_session_id"], sessions[0]["id"]);
    assert_duration(&history[0], 360.0);

    let second = support::service_on_shared(&dryer.service).await;
    dryer.publish(backlog).await;
    drained(&dryer).await;
    assert_checkpoint(&dryer, 0).await;
    let url = format!("http://{second}{}", dryer.path);
    let resumed = expect(workshop_client("admin").get(url), 200).await;
    assert_eq!(resumed["sessions"], json!(sessions));
    assert_eq!(dryer.history(&spool).await, history);
}
