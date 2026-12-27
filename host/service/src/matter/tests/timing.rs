use tokio::sync::Notify;

use super::*;

impl Device {
    fn pause_next_read(&self) -> Arc<Notify> {
        let resume = Arc::new(Notify::new());
        self.server.peer.lock().unwrap().hold_read = Some(resume.clone());
        resume
    }

    async fn wait_for_pending_read(&self) {
        timeout(Duration::from_secs(3), async {
            while self.server.peer.lock().unwrap().hold_read.is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn a_live_read_that_outlasts_the_switch_report_cannot_authorize_dispatch() {
    let w = Workshop::new(
        Device::start(Capability::Switch).await,
        assignment(Capability::Switch),
    );
    let resume = w.fixture.pause_next_read();
    let change = async {
        w.fixture.wait_for_pending_read().await;
        w.fixture.time.store(65, Ordering::SeqCst);
        resume.notify_one();
    };
    let (result, ()) = tokio::join!(w.switch(&w.admin, target(Capability::Switch)), change);
    assert_eq!(result, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn an_outage_during_a_refresh_discards_the_delayed_read() {
    let d = Device::start(Capability::Power).await;
    let resume = d.pause_next_read();
    d.time.store(22, Ordering::SeqCst);
    d.server
        .event(json!({"event":"attribute_updated","data":[42,"1/144/8",700]}));
    d.wait_for_pending_read().await;
    d.server.event(json!({"event":"node_removed","data":77}));
    d.server
        .event(json!({"event":"attribute_updated","data":[42,"1/144/8",200]}));
    d.server
        .event(json!({"event":"server_shutdown","data":null}));
    d.wait(|live| !live.online).await;
    resume.notify_one();
    let gap = d.latest().await;
    assert_eq!(gap.freshness(at(22)), Freshness::Unavailable);
    assert_eq!(gap.observed_at(), at(22));
}

#[tokio::test]
async fn publication_blocks_rotation_but_not_new_telemetry() {
    let d = Device::start(Capability::Power).await;
    let held = d
        .hold(target(Capability::Power).endpoint)
        .await
        .unwrap()
        .into_publication();
    assert!(d.adapter.active.try_write().is_err());
    d.server.peer.lock().unwrap().attributes["1/144/8"] = json!(3200);
    d.hint(21).await;
    assert_eq!(d.latest().await.evidence(), watts(3.2));
    drop(held);
    d.replace(false).await;
    assert_eq!(
        d.hold(target(Capability::Power).endpoint)
            .await
            .unwrap()
            .latest(),
        None
    );
}

#[tokio::test]
async fn devices_with_deferred_check_in_cannot_offer_a_switch() {
    let d = Device::new(Capability::Switch).await;
    d.server.peer.lock().unwrap().attributes["0/29/1"] = json!([29, 40, 70]);
    let pairing = d
        .adapter
        .commission(&d.admin, &d.admin.caller, CODE)
        .await
        .unwrap();
    assert_eq!(
        d.adapter
            .review(
                &d.admin,
                &d.admin.caller,
                pairing,
                1,
                Access::DedicatedOutlet
            )
            .await
            .err(),
        Some(DeviceError::Unsupported)
    );
}
