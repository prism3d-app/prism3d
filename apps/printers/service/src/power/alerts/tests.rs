mod fixture;

use serde_json::{Value, json};
use std::sync::atomic::Ordering;

use super::*;
use fixture::{Fixture, reading, recipient};

#[tokio::test]
async fn strict_threshold_unknowns_and_restarts_do_not_duplicate_or_rearm() {
    let f = Fixture::new().await;
    let cached = f.meter.sample(f.target, reading(275.0, Quality::Measured));
    f.save(Some(f.config(&[1, 2]))).await;
    f.inputs.observe(vec![cached]).await;
    assert!(!f.drain().await);
    f.report(250.0).await;
    assert!(!f.drain().await);
    f.report(250.25).await;
    f.report(260.0).await;
    assert!(f.drain().await);
    let sent = f.delivery.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].0, sent[1].0);
    assert!(
        sent.iter()
            .all(|(_, _, text)| text == "Bench {watts}: 250.25 W")
    );
    assert!(
        sent.iter()
            .any(|(_, target, _)| *target == recipient(1).destination())
    );
    assert!(
        sent.iter()
            .any(|(_, target, _)| *target == recipient(2).destination())
    );

    // Reconstruct the input and sender against the same durable store.
    let restarted = Inputs {
        pool: f.inputs.pool.clone(),
        source: f.inputs.source.clone(),
    };
    restarted.observe(Vec::new()).await;
    f.read(Reading::Unavailable).await;
    f.read(reading(0.0, Quality::Estimated)).await;
    let stale = f.meter.sample(f.target, reading(0.0, Quality::Measured));
    f.meter.tick();
    restarted.observe(vec![stale]).await;
    f.report(300.0).await;
    assert!(
        !worker::drain(&restarted, &f.delivery.sender())
            .await
            .unwrap()
    );
    f.report(250.0).await;
    restarted.observe(vec![stale]).await;
    f.report(251.0).await;
    assert!(
        worker::drain(&restarted, &f.delivery.sender())
            .await
            .unwrap()
    );
    let sent = f.delivery.sent();
    assert_eq!(sent.len(), 4);
    assert_ne!(sent[0].0, sent[2].0);
    assert_eq!(f.meter.commands.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn edits_disable_and_exact_rebind_preserve_the_active_latch() {
    let mut f = Fixture::new().await;
    f.save(Some(f.config(&[1]))).await;
    f.save(Some(f.config(&[2]))).await;
    f.report(270.0).await; // An armed edit did not require a low sample first.
    assert!(f.drain().await);
    assert_eq!(f.delivery.sent()[0].1, recipient(2).destination());
    f.save(None).await;
    f.report(0.0).await; // Disabled policy cannot observe a recovery.
    f.save(Some(f.config(&[1]))).await;
    f.report(290.0).await;
    assert!(!f.drain().await);
    f.meter.tick();
    f.rebind().await;
    f.report(0.0).await; // Old policy mustn't re-arm from a newly bound meter.
    f.save(Some(f.config(&[3]))).await;
    f.report(280.0).await;
    assert!(!f.drain().await);
    f.report(249.0).await;
    f.report(280.0).await;
    assert!(f.drain().await);
    assert_eq!(f.delivery.sent().len(), 2);
    assert_eq!(f.delivery.sent()[1].1, recipient(3).destination());
    assert_eq!(f.meter.commands.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn unclaimed_work_waits_for_startup_evidence_but_never_follows_a_rebind() {
    let mut f = Fixture::new().await;
    f.save(Some(f.config(&[1]))).await;
    f.report(270.0).await;
    f.meter.unreadable.store(true, Ordering::SeqCst);
    assert!(worker::drain(&f.inputs, &f.sender).await.is_err());
    assert!(f.delivery.sent().is_empty());
    f.meter.unreadable.store(false, Ordering::SeqCst);
    assert!(f.drain().await);
    f.report(0.0).await;
    f.report(270.0).await;
    f.rebind().await;
    assert!(f.drain().await); // Withdrawn, not dispatched.
    assert!(!f.drain().await);
    assert_eq!(f.delivery.sent().len(), 1);
}

#[tokio::test]
async fn failed_changed_and_uncertain_sends_never_repeat_within_an_episode() {
    let f = Fixture::new().await;
    f.save(Some(f.config(&[1]))).await;
    for mode in [1, 2, 4] {
        f.delivery.mode.store(mode, Ordering::SeqCst);
        f.report(270.0).await;
        assert_eq!(f.drain().await, mode != 2);
        f.report(310.0).await;
        assert_eq!(
            worker::drain(&f.inputs, &f.delivery.sender())
                .await
                .unwrap(),
            mode == 2
        );
        assert!(!f.drain().await);
        f.report(250.0).await;
    }
    assert_eq!(f.delivery.sent().len(), 3);
    assert_eq!(f.meter.commands.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn slow_delivery_does_not_hold_up_telemetry_or_authorized_policy_edits() {
    let f = Fixture::new().await;
    f.save(Some(f.config(&[1]))).await;
    f.report(270.0).await;
    f.delivery.mode.store(3, Ordering::SeqCst);
    let send = f.drain();
    tokio::pin!(send);
    tokio::select! {
        () = f.delivery.arrived.notified() => {},
        result = &mut send => panic!("send returned before the provider answered: {result}"),
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        f.report(0.0).await;
        assert!(
            !store::policy(&f.inputs.pool, f.printer)
                .await
                .unwrap()
                .unwrap()
                .active
        );
        f.report(270.0).await;
        f.save(None).await;
    })
    .await
    .unwrap();
    f.delivery.resume.notify_one();
    assert!(send.await);
    assert!(!f.drain().await);
    assert_eq!(f.delivery.sent().len(), 1);
}

#[tokio::test]
async fn a_writer_gap_does_not_turn_a_missed_low_sample_into_recovery() {
    let f = Fixture::new().await;
    f.save(Some(f.config(&[1]))).await;
    f.report(270.0).await;
    assert!(f.drain().await);
    let mut writer = f.inputs.pool.begin().await.unwrap();
    crate::power::store::lock_printer(&mut writer, f.printer.into(), sea_query::LockType::Update)
        .await
        .unwrap();
    f.report(0.0).await;
    writer.rollback().await.unwrap();
    f.report(270.0).await;
    assert!(!f.drain().await);
    f.report(0.0).await;
    f.report(270.0).await;
    assert!(f.drain().await);
    assert_eq!(f.delivery.sent().len(), 2);
}

#[tokio::test]
async fn admin_api_validates_exact_review_and_turns_off_without_meter_access() {
    let f = Fixture::new().await;
    let (base, identity, server) = f.api().await;
    let client = reqwest::Client::new();
    let url = format!("{base}/{}", f.printer);
    let put = |value: &Value| client.put(&url).json(value).send();
    let mut edit = json!({ "revision": null, "configuration": {
        "binding": f.binding, "source_revision": Uuid::from(f.target.revision), "threshold": 250.5,
        "message": "{printer}: {watts} W", "destinations": [recipient(1)]
    }});
    assert_eq!(put(&edit).await.unwrap().status(), 401);
    identity.admin.store(true, Ordering::SeqCst);
    assert_eq!(put(&edit).await.unwrap().status(), 401);
    identity.verified_session.store(true, Ordering::SeqCst);
    let response = client.get(&base).send().await.unwrap();
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let list = response.json::<Value>().await.unwrap();
    assert_eq!(list[0]["meter"]["binding"], json!(f.binding));
    assert_eq!(list[0]["meter"]["fresh"], false);
    assert!(list[0]["policy"].is_null());
    edit["configuration"]["threshold"] = json!(-1);
    assert_eq!(put(&edit).await.unwrap().status(), 422);
    edit["configuration"]["threshold"] = json!(250.5);
    edit["configuration"]["destinations"][0]["revision"] = json!(Uuid::nil());
    assert_eq!(put(&edit).await.unwrap().status(), 409);
    edit["configuration"]["destinations"] = json!([recipient(1)]);
    edit["configuration"]["source_revision"] = json!(Uuid::nil());
    assert_eq!(put(&edit).await.unwrap().status(), 409);
    edit["configuration"]["source_revision"] = json!(Uuid::from(f.target.revision));
    let saved: Value = put(&edit)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["threshold"], 250.5);
    assert_eq!(put(&edit).await.unwrap().status(), 409);
    f.meter.unreadable.store(true, Ordering::SeqCst);
    let off = json!({ "revision": saved["revision"], "configuration": null });
    assert_eq!(put(&off).await.unwrap().status(), 200);
    let policy = store::policy(&f.inputs.pool, f.printer)
        .await
        .unwrap()
        .unwrap();
    assert!(!policy.enabled);
    assert!(f.delivery.sent().is_empty());
    assert_eq!(f.meter.commands.load(Ordering::SeqCst), 0);
    server.abort();
}
