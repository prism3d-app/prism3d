use prism3d_contracts::observations::measurements_v1::WriteError;

use super::*;

#[tokio::test]
async fn rotating_during_a_poll_discards_the_response_and_requires_new_evidence() {
    let mut w = Workshop::new(Capability::Power).await;
    let row = w.bind(Capability::Power).await;
    let (_dir, store) = owner(row).await;
    w.refresh
        .capture(row.endpoint, |access| store.writer(access))
        .unwrap();
    let pause = w.peer.pause("get_states");
    let monitor = w.refresh.start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(5), pause.waiting.notified())
        .await
        .unwrap();
    sqlx::query("update home_assistant_connection set revision=$1, access_token='rotated'")
        .bind(Uuid::from_u128(90))
        .execute(&w.db.host_pool)
        .await
        .unwrap();
    w.peer.change(|core| {
        core.token = "rotated";
        core.wait_at = None;
    });
    pause.resume.notify_one();
    let discarded = next_report(&mut reports).await;
    assert_eq!(discarded.status, Err(DeviceError::SourceChanged));
    assert!(discarded.writes.is_empty());
    monitor.changed();
    let unchanged = next_report(&mut reports).await;
    assert_eq!(unchanged.status, Ok(Connection::Connected));
    assert!(unchanged.writes.is_empty());
    assert_eq!(w.power.current(&w.admin, row.key()).await, Ok(None));

    w.second.store(120, Ordering::SeqCst);
    w.peer
        .change(|core| core.states[0]["last_reported"] = json!(conformance::at(119)));
    monitor.changed();
    let fresh = next_report(&mut reports).await;
    assert_eq!(fresh.writes[&row.endpoint], Ok(WriteOutcome::Committed));
    w.refresh = monitor.shutdown().await.unwrap();
    let current = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(current.sample.target().revision, Uuid::from_u128(90).into());
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn one_meter_publishes_once_per_report_and_preserves_outages_on_reconnect() {
    let mut w = Workshop::new(Capability::Power).await;
    let row = w.bind(Capability::Power).await;
    let (_dir, store) = owner(row).await;
    let mut notices = store.subscribe();
    for _ in 0..2 {
        w.refresh
            .capture(row.endpoint, |access| store.writer(access))
            .unwrap();
    }
    let monitor = w.refresh.start();
    let mut reports = monitor.reports();
    let committed = std::collections::HashMap::from([(row.endpoint, Ok(WriteOutcome::Committed))]);
    assert_eq!(next_report(&mut reports).await.writes, committed);
    assert_eq!(notices.try_recv().unwrap(), row.endpoint.series().unwrap());
    monitor.changed();
    assert!(next_report(&mut reports).await.writes.is_empty());
    assert!(notices.is_empty());

    w.peer.change(|core| core.fault = Fault::Disconnect);
    w.second.store(120, Ordering::SeqCst);
    monitor.changed();
    let outage = next_report(&mut reports).await;
    assert_eq!(outage.status, Err(DeviceError::Unavailable));
    assert_eq!(outage.writes, committed);
    let offline = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(offline.freshness, Freshness::Unavailable);
    assert_eq!(offline.sample.observed_at(), conformance::at(120));

    w.peer.change(|core| core.fault = Fault::Healthy);
    monitor.changed();
    let old = next_report(&mut reports).await;
    assert_eq!(old.status, Ok(Connection::Connected));
    assert!(old.writes.is_empty());
    w.second.store(130, Ordering::SeqCst);
    w.peer
        .change(|core| core.states[0]["last_reported"] = json!(conformance::at(129)));
    monitor.changed();
    assert_eq!(next_report(&mut reports).await.writes, committed);
    let online = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(online.freshness, Freshness::Fresh);
    assert_eq!(online.sample.observed_at(), conformance::at(129));

    let mut refresh = monitor.shutdown().await.unwrap();
    refresh.stop_capture(row.endpoint);
    w.peer
        .change(|core| core.states[0]["last_reported"] = json!(conformance::at(130)));
    let monitor = refresh.start();
    assert!(next_report(&mut monitor.reports()).await.writes.is_empty());
    w.refresh = monitor.shutdown().await.unwrap();
    let live = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(live.sample.observed_at(), conformance::at(130));
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn an_invalid_registry_or_retired_generation_never_writes_a_reading() {
    let mut w = Workshop::new(Capability::Power).await;
    let row = w.bind(Capability::Power).await;
    let (_dir, store) = owner(row).await;
    let series = row.endpoint.series().unwrap();
    w.refresh
        .capture(row.endpoint, |access| store.writer(access))
        .unwrap();
    let mut notices = store.subscribe();
    w.peer.change(|core| core.fault = Fault::DuplicateRegistry);
    let monitor = w.refresh.start();
    let mut reports = monitor.reports();
    let invalid = next_report(&mut reports).await;
    assert_eq!(invalid.status, Err(DeviceError::Ambiguous));
    assert!(invalid.writes.is_empty());
    store
        .activate(
            series.source,
            Some(series.generation),
            Uuid::from_u128(99).into(),
        )
        .await
        .unwrap();
    w.peer.change(|core| {
        core.fault = Fault::Healthy;
        core.states[0]["last_reported"] = json!(conformance::at(115));
    });
    w.second.store(120, Ordering::SeqCst);
    monitor.changed();
    let retired = next_report(&mut reports).await;
    assert_eq!(retired.status, Ok(Connection::Connected));
    assert_eq!(
        retired.writes[&row.endpoint],
        Err(DeviceError::Submission(WriteError::StaleSource))
    );
    monitor.shutdown().await.unwrap();
    assert!(notices.try_recv().is_err());
}
