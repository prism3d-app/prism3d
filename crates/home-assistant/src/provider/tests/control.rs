use super::*;

#[tokio::test]
async fn a_removed_switch_does_not_invalidate_a_quiet_meter() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    w.fixture.peer.change(|core| {
        core.registry.push(json!({
            "device_id": Uuid::from_u128(4), "id": Uuid::from_u128(8), "entity_id": "sensor.power"
        }));
        core.states.push(json!({
            "entity_id":"sensor.power","state":"17","last_reported":at(20).to_rfc3339(),
            "attributes":{"device_class":"power","unit_of_measurement":"W"}
        }));
    });
    let catalog = w.fixture.discover().await.unwrap().unwrap();
    let meter = catalog
        .targets()
        .find(|t| t.endpoint.channel.capability == Capability::Power)
        .unwrap();
    w.fixture.peer.change(|core| {
        core.registry.remove(0);
        core.states.remove(0);
    });
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.fixture.sent(), []);
    let sample = w
        .fixture
        .hold(meter.endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(sample.evidence(), conformance::watts(17.0));
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn a_quiet_switch_is_stale_not_a_new_report_or_an_outage() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    w.fixture.time(111);
    w.fixture.discover().await.unwrap();
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::NotFresh)
    );
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Stale);
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn a_silent_switch_during_preflight_is_an_outage_not_a_command() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    w.fixture.peer.change(|core| core.states.clear());
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::NotFresh)
    );
    assert_eq!(
        w.read().await.unwrap().unwrap().freshness,
        Freshness::Unavailable
    );
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn a_switch_lost_or_unavailable_since_discovery_is_not_commanded() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    let switch = target(Capability::Switch);
    w.fixture
        .peer
        .change(|core| core.states[0]["state"] = json!("unknown"));
    assert_eq!(w.switch(&w.admin, switch).await, Err(DeviceError::NotFresh));
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.evidence(),
        Evidence::Switch(None)
    );
    w.fixture.event(Event::Reconnect).await;
    w.fixture
        .peer
        .change(|core| core.registry[0]["id"] = json!(Uuid::from_u128(91)));
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn revoked_core_access_invalidates_evidence_until_a_new_report() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    let switch = target(Capability::Switch);
    w.fixture.peer.change(|core| core.fault = Fault::Reject);
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Err(DeviceError::Unavailable)
    );
    assert_eq!(
        w.read().await.unwrap().unwrap().freshness,
        Freshness::Unavailable
    );
    w.fixture.peer.change(|core| core.fault = Fault::Healthy);
    w.fixture.discover().await.unwrap();
    assert_eq!(w.switch(&w.admin, switch).await, Err(DeviceError::NotFresh));
    w.fixture.event(Event::Reconnect).await;
    assert_eq!(
        w.devices
            .set_switch(&w.grant, &w.admin, w.key, switch, SwitchState::Off)
            .await,
        Ok(SwitchOutcome::Acknowledged)
    );
    assert_eq!(w.fixture.sent(), [(switch, SwitchState::Off)]);
}

#[tokio::test]
async fn a_switch_report_expiring_during_verification_prevents_handoff() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    let pause = w.fixture.peer.pause("get_states");
    let (result, ()) = tokio::join!(w.switch(&w.admin, target(Capability::Switch)), async {
        pause.waiting.notified().await;
        w.fixture.time(110);
        pause.resume.notify_one();
    });
    assert_eq!(result, Err(DeviceError::NotFresh));
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Stale);
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn a_stalled_receipt_is_uncertain_and_never_replayed() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    let switch = target(Capability::Switch);
    let pause = w.fixture.peer.pause("call_service");
    let (result, ()) = tokio::join!(w.switch(&w.admin, switch), async {
        pause.waiting.notified().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(11)).await;
    });
    tokio::time::resume();
    pause.resume.notify_one();
    assert_eq!(result, Ok(SwitchOutcome::Uncertain));
    assert_eq!(w.switch(&w.admin, switch).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), [(switch, SwitchState::On)]);
}

#[tokio::test]
async fn a_cancelled_receipt_requires_a_new_observation_before_retry() {
    let w = Workshop::new(outlet().await, assignment(Capability::Switch));
    let switch = target(Capability::Switch);
    let pause = w.fixture.peer.pause("call_service");
    tokio::select! {
        result = w.switch(&w.admin, switch) => panic!("premature command result: {result:?}"),
        () = pause.waiting.notified() => (),
    }
    pause.resume.notify_one();
    assert_eq!(w.switch(&w.admin, switch).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), [(switch, SwitchState::On)]);
    w.fixture.rotate().await;
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn a_cancelled_request_cannot_release_the_owned_command_fence_before_acknowledgement() {
    let w = Arc::new(Workshop::new(
        outlet().await,
        assignment(Capability::Switch),
    ));
    let switch = target(Capability::Switch);
    let pause = w.fixture.peer.pause("call_service");
    // The current port borrows both non-source holds. Model the release
    // retaining the entire operation, not just the socket's reply future.
    let mut operations = tokio::task::JoinSet::new();
    let (reply, request) = tokio::sync::oneshot::channel();
    let owner = w.clone();
    operations.spawn(async move {
        let result = owner.switch(&owner.admin, switch).await;
        reply.send(result).unwrap_err()
    });
    tokio::select! {
        () = pause.waiting.notified() => (),
        done = operations.join_next() => panic!("early completion: {done:?}"),
    }
    drop(request);
    assert_locked(&w.fixture.db.pool).await;
    pause.resume.notify_one();
    assert_eq!(
        operations.join_next().await.unwrap().unwrap(),
        Ok(SwitchOutcome::Acknowledged)
    );
    w.fixture.rotate().await;
    assert_eq!(
        w.switch(&w.admin, switch).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(w.fixture.sent(), [(switch, SwitchState::On)]);
}

async fn assert_locked(pool: &Pool) {
    match pool {
        Pool::Postgres(pg) => {
            let error =
                sqlx::query("select revision from home_assistant_connection for update nowait")
                    .fetch_one(pg)
                    .await
                    .unwrap_err();
            assert_eq!(error.as_database_error().unwrap().code().unwrap(), "55P03");
        }
        Pool::Sqlite(sqlite) => {
            let mut connection = sqlite.acquire().await.unwrap();
            sqlx::query("pragma busy_timeout=0")
                .execute(&mut *connection)
                .await
                .unwrap();
            let error = sqlx::query("begin immediate")
                .execute(&mut *connection)
                .await
                .unwrap_err();
            assert_eq!(error.as_database_error().unwrap().code().unwrap(), "5");
        }
    }
}
