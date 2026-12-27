use std::{
    fs::{Permissions, set_permissions},
    os::unix::fs::PermissionsExt,
};

use serde_json::Value;
use tokio::sync::Notify;

use super::*;

#[tokio::test]
async fn restart_restores_identity_but_reads_again_instead_of_reusing_the_cache() {
    let mut d = Device::start(Capability::Power).await;
    let previous = d.latest().await;
    let saved = {
        let guard = d.adapter.active.read().await;
        serde_json::to_vec(&*guard.as_ref().unwrap().enrollment).unwrap()
    };
    d.adapter = adapter(&d.server, d.time.clone());
    d.time.store(21, Ordering::SeqCst);
    d.server.peer.lock().unwrap().attributes["1/144/8"] = json!(31000);
    d.adapter
        .configure(None, ids(), serde_json::from_slice(&saved).unwrap())
        .await
        .unwrap();
    d.wait(|live| live.online).await;
    let next = d.latest().await;
    assert_eq!(next.target(), previous.target());
    assert_ne!(next.id(), previous.id());
    assert_eq!(next.observed_at(), at(21));
    assert_eq!(next.evidence(), watts(31.0));
}

#[tokio::test]
async fn rollback_or_replacement_does_not_authorize_old_commands() {
    for mismatch in [
        "fabric",
        "date",
        "uid",
        "type",
        "commands",
        "second relay",
        "missing uid",
    ] {
        let w = Workshop::new(
            Device::start(Capability::Switch).await,
            assignment(Capability::Switch),
        );
        {
            let mut peer = w.fixture.server.peer.lock().unwrap();
            match mismatch {
                "fabric" => peer.fabric = FABRIC - 1,
                "date" => peer.node["date_commissioned"] = json!("2026-02-02T02:02:02.000000"),
                "uid" => peer.attributes["0/40/18"] = json!("other"),
                "type" => peer.attributes["1/29/0"] = json!([{"0":256,"1":1}]),
                "commands" => peer.attributes["1/6/65529"] = json!([1]),
                "second relay" => peer.attributes["2/29/1"] = json!([29, 6]),
                "missing uid" => peer.attributes["0/40/18"] = Value::Null,
                _ => unreachable!(),
            }
        }
        let error = if mismatch == "second relay" {
            DeviceError::Ambiguous
        } else {
            DeviceError::SourceChanged
        };
        assert_eq!(
            w.switch(&w.admin, target(Capability::Switch)).await,
            Err(error)
        );
        assert_eq!(w.read().await, Err(error));
        assert_eq!(w.fixture.sent(), []);
    }
}

#[tokio::test]
async fn a_dropped_verified_connection_never_dispatches_on_another_one() {
    let w = Workshop::new(
        Device::start(Capability::Switch).await,
        assignment(Capability::Switch),
    );
    w.fixture.server.peer.lock().unwrap().fault = Some(Fault::DropAfterRead);
    let switch = target(Capability::Switch);
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Ok(SwitchOutcome::Uncertain)
    );
    assert_eq!(w.switch(&w.admin, switch).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn an_uncorrelated_reply_cannot_confirm_removal() {
    let d = Device::new(Capability::Power).await;
    let record = d.prepare().await;
    d.server.peer.lock().unwrap().fault = Some(Fault::WrongId);
    assert_eq!(
        d.adapter.remove(&d.admin, &d.admin.caller, &record).await,
        Err(ChangeError::Refused(DeviceError::Unavailable))
    );
    assert!(d.server.peer.lock().unwrap().joined);
}

#[tokio::test]
async fn changed_state_or_unverifiable_read_prevents_handoff() {
    for (status, error) in [
        (None, DeviceError::NotFresh),
        (Some(5), DeviceError::SourceChanged),
        (Some(8), DeviceError::Unsupported),
        (Some(3), DeviceError::Unavailable),
    ] {
        let w = Workshop::new(
            Device::start(Capability::Switch).await,
            assignment(Capability::Switch),
        );
        {
            let mut peer = w.fixture.server.peer.lock().unwrap();
            peer.attributes["1/6/0"] = json!(true);
            peer.status = status;
        }
        assert_eq!(
            w.switch(&w.admin, target(Capability::Switch)).await,
            Err(error)
        );
        assert_eq!(w.fixture.sent(), []);
    }
}

#[tokio::test]
async fn stale_state_and_clock_rollback_cannot_start_a_command() {
    let w = Workshop::new(
        Device::start(Capability::Switch).await,
        assignment(Capability::Switch),
    );
    w.fixture.time.store(65, Ordering::SeqCst);
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Stale);
    assert_eq!(
        w.fixture
            .discover()
            .await
            .unwrap()
            .unwrap()
            .targets()
            .count(),
        0
    );
    w.fixture.time.store(30, Ordering::SeqCst);
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::NotFresh)
    );
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn a_cancelled_command_retains_the_source_fence_and_consumes_the_report() {
    let w = Arc::new(Workshop::new(
        Device::start(Capability::Switch).await,
        assignment(Capability::Switch),
    ));
    let delay = Arc::new(Notify::new());
    w.fixture.server.peer.lock().unwrap().delay = Some(delay.clone());
    let request = {
        let w = w.clone();
        tokio::spawn(async move { w.switch(&w.admin, target(Capability::Switch)).await })
    };
    timeout(Duration::from_secs(3), async {
        while w.fixture.sent().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert!(w.fixture.adapter.active.try_write().is_err());
    delay.notify_one();
    assert_eq!(w.read().await, Ok(None));
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::NotFresh)
    );
    assert_eq!(
        w.fixture.sent(),
        [(target(Capability::Switch), SwitchState::On)]
    );
    w.fixture.hint(22).await;
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.evidence(),
        Evidence::Switch(Some(SwitchState::On))
    );
    assert_eq!(
        w.devices
            .set_switch(
                &w.grant,
                &w.admin,
                w.key,
                target(Capability::Switch),
                SwitchState::Off
            )
            .await,
        Ok(SwitchOutcome::Acknowledged)
    );
    assert_eq!(
        w.fixture.server.peer.lock().unwrap().attributes["1/6/0"],
        false
    );
}

#[tokio::test]
async fn subscription_loss_and_removal_do_not_present_cached_state_as_fresh() {
    let d = Device::start(Capability::Power).await;
    d.time.store(35, Ordering::SeqCst);
    let mut node = d.server.peer.lock().unwrap().node.clone();
    node["available"] = json!(false);
    d.server.event(json!({"event":"node_updated","data":node}));
    d.wait(|live| !live.online).await;
    assert_eq!(d.latest().await.freshness(at(35)), Freshness::Unavailable);
    assert_eq!(d.discover().await, Err(DeviceError::Unavailable));
    d.time.store(36, Ordering::SeqCst);
    d.wait(|live| live.online).await;
    d.server.event(json!({"event":"node_removed","data":42}));
    d.wait(|live| live.blocked == Some(DeviceError::SourceChanged))
        .await;
    assert_eq!(d.discover().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn restored_enrollment_requires_unique_membership_and_matching_fabric() {
    for (duplicate, fabric, error) in [
        (true, FABRIC, DeviceError::Ambiguous),
        (false, FABRIC + 1, DeviceError::SourceChanged),
    ] {
        let d = Device::new(Capability::Power).await;
        let record = d.prepare().await;
        {
            let mut peer = d.server.peer.lock().unwrap();
            peer.duplicate = duplicate;
            peer.fabric = fabric;
        }
        d.adapter
            .configure(None, ids(), record.clone())
            .await
            .unwrap();
        d.wait(|live| live.blocked == Some(error)).await;
        assert_eq!(d.discover().await, Err(error));
        let mut rotated = ids();
        rotated.version.revision = Uuid::new_v4().into();
        assert_eq!(
            d.adapter.configure(Some(source()), rotated, record).await,
            Err(error)
        );
        assert_eq!(
            d.hold(target(Capability::Power).endpoint).await.err(),
            Some(error)
        );
    }
}

#[tokio::test]
async fn unsafe_sockets_and_incompatible_controllers_never_receive_setup_codes() {
    let d = Device::new(Capability::Power).await;
    let start = |code| d.adapter.commission(&d.admin, &d.admin.caller, code);
    let denied = Some(ChangeError::Refused(DeviceError::Forbidden));
    assert_eq!(start("invalid").await.err(), denied);
    let dir = d.server.dir.path();
    set_permissions(dir, Permissions::from_mode(0o770)).unwrap();
    assert_eq!(start(CODE).await.err(), denied);
    set_permissions(dir, Permissions::from_mode(0o750)).unwrap();
    set_permissions(dir.join("ws.sock"), Permissions::from_mode(0o666)).unwrap();
    assert_eq!(start(CODE).await.err(), denied);
    set_permissions(dir.join("ws.sock"), Permissions::from_mode(0o660)).unwrap();
    d.server.peer.lock().unwrap().schema = 12;
    assert_eq!(
        start(CODE).await.err(),
        Some(ChangeError::Refused(DeviceError::Unsupported))
    );
    assert!(!d.server.peer.lock().unwrap().joined);
}

#[tokio::test]
async fn lost_commission_or_removal_reply_never_activates_or_retries() {
    let d = Device::new(Capability::Power).await;
    d.server.peer.lock().unwrap().fault = Some(Fault::LoseReply);
    assert_eq!(
        d.adapter
            .commission(&d.admin, &d.admin.caller, CODE)
            .await
            .err(),
        Some(ChangeError::Uncertain)
    );
    assert!(d.server.peer.lock().unwrap().joined);
    assert_eq!(d.discover().await, Ok(None));
    let d = Device::new(Capability::Power).await;
    let record = d.prepare().await;
    d.server.peer.lock().unwrap().fault = Some(Fault::LoseReply);
    assert_eq!(
        d.adapter.remove(&d.admin, &d.admin.caller, &record).await,
        Err(ChangeError::Uncertain)
    );
    assert!(!d.server.peer.lock().unwrap().joined);
    assert_eq!(d.discover().await, Ok(None));
}

#[tokio::test]
async fn enrollment_needs_supported_measurements_or_an_explicit_single_plug() {
    let d = Device::new(Capability::Switch).await;
    let pairing = d
        .adapter
        .commission(&d.admin, &d.admin.caller, CODE)
        .await
        .unwrap();
    let review = |access| {
        d.adapter
            .review(&d.admin, &d.admin.caller, pairing.clone(), 1, access)
    };
    assert_eq!(
        review(Access::Monitor).await.err(),
        Some(DeviceError::Unsupported)
    );
    d.server.peer.lock().unwrap().node["is_bridge"] = json!(true);
    assert_eq!(
        review(Access::DedicatedOutlet).await.err(),
        Some(DeviceError::Unsupported)
    );
    {
        let mut peer = d.server.peer.lock().unwrap();
        peer.node["is_bridge"] = json!(false);
        peer.attributes["1/29/0"] = json!([{"0":266},{"0":266}]);
    }
    assert_eq!(
        review(Access::DedicatedOutlet).await.err(),
        Some(DeviceError::Ambiguous)
    );
    d.server.peer.lock().unwrap().attributes["1/29/0"] = json!([{"0":256}]);
    assert_eq!(
        review(Access::DedicatedOutlet).await.err(),
        Some(DeviceError::Unsupported)
    );
}

#[tokio::test]
async fn unsafe_restored_identifiers_and_in_place_replacements_are_rejected() {
    let d = Device::new(Capability::Switch).await;
    let record = d.prepare().await;
    let mut bad = record.clone();
    bad.pairing.node_id = u64::MAX;
    assert_eq!(
        d.adapter.configure(None, ids(), bad).await,
        Err(DeviceError::SourceChanged)
    );
    let missing = Registration {
        device: Uuid::nil().into(),
        ..ids()
    };
    assert_eq!(
        d.adapter.configure(None, missing, record.clone()).await,
        Err(DeviceError::Unsupported)
    );
    d.adapter
        .configure(None, ids(), record.clone())
        .await
        .unwrap();
    d.wait(|live| live.online).await;
    assert_eq!(
        d.adapter
            .configure(Some(source()), ids(), record.clone())
            .await,
        Err(DeviceError::SourceChanged)
    );
    let mut changed = ids();
    changed.version.revision = Uuid::new_v4().into();
    changed.channel = Uuid::new_v4().into();
    assert_eq!(
        d.adapter.configure(Some(source()), changed, record).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(d.latest().await.target(), target(Capability::Switch));
}

#[tokio::test]
async fn per_path_failures_do_not_hide_a_healthy_meter_or_authorize_a_relay() {
    let d = Device::new(Capability::Power).await;
    d.server.peer.lock().unwrap().attributes["1/145/1"] = json!({"0":1_500_000});
    let record = d.prepare().await;
    d.adapter.configure(None, ids(), record).await.unwrap();
    d.wait(|live| live.online).await;
    {
        let mut peer = d.server.peer.lock().unwrap();
        peer.attributes.as_object_mut().unwrap().remove("1/145/1");
        peer.path_status = Some(json!({"1/145/1":{"status":134}}));
    }
    d.time.store(25, Ordering::SeqCst);
    d.server
        .event(json!({"event":"attribute_updated","data":[42,"1/145/1",null]}));
    d.wait(|live| live.samples[&Capability::Power].observed_at() == at(25))
        .await;
    assert_eq!(d.latest().await.evidence(), watts(42.0));
    let energy = d
        .hold(target(Capability::Energy).endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(energy.freshness(at(25)), Freshness::Unavailable);

    let w = Workshop::new(
        Device::start(Capability::Switch).await,
        assignment(Capability::Switch),
    );
    w.fixture.server.peer.lock().unwrap().path_status = Some(json!({"1/6/65529":{"status":126}}));
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::Unavailable)
    );
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn malformed_or_missing_attributes_are_not_zero_and_do_not_hide_other_roles() {
    let d = Device::new(Capability::Power).await;
    d.server.peer.lock().unwrap().attributes["1/145/1"] = json!({"0":1_000_000});
    let record = d.prepare().await;
    d.adapter.configure(None, ids(), record).await.unwrap();
    d.wait(|live| live.online).await;
    for (second, value) in [
        (22, Value::Null),
        (23, json!(-1)),
        (24, json!(0.5)),
        (25, json!(u64::MAX)),
    ] {
        d.server.peer.lock().unwrap().attributes["1/144/8"] = value;
        d.hint(second).await;
        assert_eq!(
            d.latest().await.freshness(at(second)),
            Freshness::Unavailable
        );
        assert_eq!(
            d.discover()
                .await
                .unwrap()
                .unwrap()
                .targets()
                .collect::<Vec<_>>(),
            [target(Capability::Energy)]
        );
    }
    d.server.peer.lock().unwrap().attributes["1/144/8"] = json!(0);
    d.hint(26).await;
    assert_eq!(d.latest().await.evidence(), watts(0.0));
}
