use super::*;

#[test]
fn a_broker_must_be_an_explicit_private_address_with_trust_and_credentials() {
    let refused = |address: &str, user: &str, password: &str| {
        Connection::new(
            address.parse().unwrap(),
            vec![],
            user.into(),
            password.into(),
        )
        .unwrap_err()
    };
    for address in [
        "127.0.0.1",
        "169.254.169.254",
        "0.0.0.0",
        "224.0.0.1",
        "8.8.8.8",
        "192.168.0.0",
        "10.0.0.255",
        "100.64.0.1",
    ] {
        assert_eq!(refused(address, "user", PASSWORD), DeviceError::Forbidden);
    }
    for (user, password) in [("", PASSWORD), ("user", " "), ("user", "bad\0data")] {
        assert_eq!(
            refused("192.168.0.5", user, password),
            DeviceError::Forbidden
        );
    }
    assert_eq!(
        refused("10.0.0.2", "user", PASSWORD),
        DeviceError::Unsupported
    );
}

fn mapping(topic: &str, kind: Capability) -> Mapping {
    Mapping {
        id: Uuid::from_u128(5).into(),
        capability: kind,
        topic: topic.to_owned(),
    }
}

fn request(scope: &str, status: &str, mappings: Vec<Mapping>) -> Result<Registration, DeviceError> {
    Registration::new(
        source(),
        Uuid::from_u128(3).into(),
        Uuid::from_u128(4).into(),
        scope,
        status.into(),
        mappings,
    )
}

#[test]
fn scoping_excludes_filters_commands_and_conflicting_or_unbounded_mappings() {
    let power = |topic| mapping(topic, Capability::Power);
    for topic in [
        "shop/bench2/meter",
        "shop/bench/#",
        "shop/bench/+/meter",
        "shop/bench/$SYS",
        "shop/bench/set",
        "shop/bench/CmNd/outlet",
        "shop/bench//meter",
        "shop/bench/../another",
        "shop/bench/prism3d/events",
        "shop/bench/watts\0",
    ] {
        assert_eq!(
            request(SCOPE, STATUS, vec![power(topic)]).err(),
            Some(DeviceError::Forbidden)
        );
    }
    assert_eq!(
        request("$share", STATUS, vec![power(METER)]).err(),
        Some(DeviceError::Forbidden)
    );
    assert_eq!(
        request(SCOPE, "$SYS/broker", vec![power(METER)]).err(),
        Some(DeviceError::Forbidden)
    );
    assert_eq!(
        request(SCOPE, STATUS, vec![]).err(),
        Some(DeviceError::Unsupported)
    );
    assert_eq!(
        request(SCOPE, STATUS, vec![mapping(METER, Capability::Switch)]).err(),
        Some(DeviceError::Unsupported)
    );
    for mappings in [
        vec![power(STATUS)],
        vec![power(METER), power("shop/bench/other")],
        vec![power(METER), mapping(METER, Capability::Energy)],
    ] {
        assert_eq!(
            request(SCOPE, STATUS, mappings).err(),
            Some(DeviceError::Ambiguous)
        );
    }
}

#[tokio::test]
async fn disabled_is_inert_and_a_refused_subscription_exposes_no_partial_catalog() {
    let broker = Broker::start().await;
    let adapter = Mqtt::default();
    let config = connection(&broker, PASSWORD);
    let diagnostic = format!("{config:?}");
    assert!(!diagnostic.contains(PASSWORD)); // allow-text-assert: a broker secret must be absent
    assert!(!diagnostic.contains("viewer")); // allow-text-assert: broker login is private
    assert_eq!(adapter.discover().await, Ok(None));
    assert_eq!(
        adapter.disable(source()).await,
        Err(DeviceError::SourceChanged)
    );
    adapter
        .configure(None, registration(Capability::Power), config)
        .await
        .unwrap();
    let mut changes = adapter.updates().await;
    let session = broker.accept_rejecting(METER).await;
    timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(adapter.discover().await, Err(DeviceError::Unavailable));
    adapter.disable(source()).await.unwrap();
    session.assert_read_only().await;
}

#[tokio::test]
async fn an_untrusted_tls_broker_gets_no_login_or_topics() {
    let broker = Broker::start().await;
    let other = Broker::start().await;
    let config = connection(&other, PASSWORD).loopback(broker.port);
    let adapter = Mqtt::default();
    adapter
        .configure(None, registration(Capability::Power), config)
        .await
        .unwrap();
    broker.expect_tls_rejection().await;
    assert_eq!(adapter.discover().await, Err(DeviceError::Unavailable));
    adapter.disable(source()).await.unwrap();
}

#[tokio::test]
async fn a_stopped_worker_cannot_keep_serving_fresh_values() {
    let device = Device::meter().await;
    let mut updates = device.changes().await;
    device
        .adapter
        .subscription
        .read()
        .await
        .active
        .as_ref()
        .unwrap()
        .worker
        .abort();
    assert!(updates.changed().await.is_err());
    assert_eq!(device.discover().await, Err(DeviceError::Unavailable));
    assert_eq!(
        device.hold(target(Capability::Power).endpoint).await.err(),
        Some(DeviceError::Unavailable)
    );
    device.stop().await;
}

#[tokio::test]
async fn retirement_waits_for_publication_without_stalling_new_measurements() {
    let device = Device::meter().await;
    let hold = device
        .hold(target(Capability::Power).endpoint)
        .await
        .unwrap();
    let publication = hold.into_publication();
    device.time.store(22, Ordering::SeqCst);
    device.send(METER, &measurement(22, 17.0, "W"), false).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(17.0));
    tokio::time::pause();
    assert_eq!(
        device.adapter.disable(source()).await,
        Err(DeviceError::Unavailable)
    );
    tokio::time::resume();
    drop(publication);
    device.stop().await;
}

#[tokio::test]
async fn no_disclosure_before_the_broker_accepts_all_topics() {
    let broker = Broker::start().await;
    let adapter = Mqtt {
        clock: Clock::new(|| at(21)),
        ..Mqtt::default()
    };
    let staged = Arc::new(tokio::sync::Semaphore::new(0));
    let mut config = connection(&broker, PASSWORD);
    config.staged = Some(staged.clone());
    adapter
        .configure(None, registration(Capability::Power), config)
        .await
        .unwrap();
    let mut changes = adapter.updates().await;
    let mut session = broker.accept_unacked().await;
    session
        .publish(METER, &measurement(20, 42.0, "W"), true)
        .await;
    session.publish(STATUS, &heartbeat(20, true), true).await;
    // A live update after the two retained packets is still legal before
    // SUBACK. It must replace the earlier sample, not force a reconnect.
    session
        .publish(METER, &measurement(21, 17.0, "W"), false)
        .await;
    timeout(Duration::from_secs(5), staged.acquire_many(3))
        .await
        .unwrap()
        .unwrap()
        .forget();
    assert!(!changes.has_changed().unwrap());
    assert_eq!(adapter.discover().await, Err(DeviceError::Unavailable));
    session.ack().await;
    timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    let held = adapter
        .hold(target(Capability::Power).endpoint)
        .await
        .unwrap();
    assert_eq!(held.latest().unwrap().evidence(), watts(17.0));
    drop(held);
    adapter.disable(source()).await.unwrap();
    session.assert_read_only().await;
}

#[tokio::test]
async fn broker_cannot_introduce_a_role_or_keep_a_stale_device_online() {
    let device = Device::meter().await;
    let first = device.latest().await;
    device
        .send("shop/bench/set", &measurement(20, 0.0, "W"), true)
        .await;
    device
        .send("shop/other/meter", &measurement(20, 7.0, "W"), false)
        .await;
    assert_eq!(device.latest().await, first);
    device.time.store(100, Ordering::SeqCst);
    device
        .send(METER, &measurement(100, 17.0, "W"), false)
        .await;
    device.send(STATUS, &heartbeat(20, true), true).await;
    device.time.store(110, Ordering::SeqCst);
    let gap = device.latest().await.unwrap();
    assert_eq!(gap.freshness(at(110)), Freshness::Unavailable);
    assert_eq!(gap.observed_at(), at(110));
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        0
    );
    device.time.store(111, Ordering::SeqCst);
    device.send(STATUS, &heartbeat(111, true), false).await;
    assert_eq!(device.latest().await, Some(gap));
    device.send(METER, &measurement(111, 0.0, "W"), false).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(0.0));
    device.stop().await;
}

#[tokio::test]
async fn bad_units_and_invalid_availability_are_outages_not_zero_or_last_good() {
    let device = Device::meter().await;
    device.time.store(21, Ordering::SeqCst);
    device
        .send(METER, &measurement(21, 45.0, "Wh"), false)
        .await;
    let gap = device.latest().await.unwrap();
    assert_eq!(gap.freshness(at(21)), Freshness::Unavailable);
    device.send(METER, &measurement(21, 42.0, "W"), false).await;
    assert_eq!(device.latest().await, Some(gap));
    device.time.store(23, Ordering::SeqCst);
    device.send(METER, &measurement(22, 42.0, "W"), false).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(42.0));
    device.send(STATUS, b"online", false).await;
    assert_eq!(
        device.latest().await.unwrap().freshness(at(23)),
        Freshness::Unavailable
    );
    device.stop().await;
}

#[tokio::test]
async fn credential_changes_cannot_relabel_a_retained_reading_or_change_a_topic() {
    let device = Device::meter().await;
    let change = |next| {
        device
            .adapter
            .configure(Some(source()), next, connection(&device.broker, PASSWORD))
    };
    assert_eq!(
        change(registration(Capability::Power)).await,
        Err(DeviceError::SourceChanged)
    );
    let mut other = request(
        SCOPE,
        STATUS,
        vec![mapping("shop/bench/other", Capability::Power)],
    )
    .unwrap();
    other.version.revision = Uuid::from_u128(42).into();
    assert_eq!(change(other).await, Err(DeviceError::SourceChanged));
    device.time.store(19, Ordering::SeqCst);
    device.replace(false).await;
    device.time.store(21, Ordering::SeqCst);
    device.send(STATUS, &heartbeat(20, true), true).await;
    device.send(METER, &measurement(20, 42.0, "W"), true).await;
    assert_eq!(device.latest().await, None);
    device.event(Event::Reconnect).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(0.0));
    device.stop().await;
}

#[tokio::test]
async fn reenabling_needs_new_evidence_even_after_a_generation_change() {
    let device = Device::meter().await;
    device.adapter.disable(source()).await.unwrap();
    device.time.store(30, Ordering::SeqCst);
    let mut next = registration(Capability::Power);
    next.generation = Uuid::from_u128(80).into();
    next.version.revision = Uuid::from_u128(81).into();
    let mut endpoint = target(Capability::Power).endpoint;
    endpoint.generation = next.generation;
    device
        .adapter
        .configure(None, next, connection(&device.broker, "new"))
        .await
        .unwrap();
    let session = device.broker.accept().await;
    let old = std::mem::replace(&mut *device.session.lock().await, session);
    old.assert_read_only().await;
    device.wait_connected().await;
    device.send(METER, &measurement(20, 42.0, "W"), true).await;
    device.send(STATUS, &heartbeat(24, true), true).await;
    assert_eq!(device.hold(endpoint).await.unwrap().latest(), None);
    device.send(METER, &measurement(29, 11.0, "W"), true).await;
    device.time.store(31, Ordering::SeqCst);
    device.send(STATUS, &heartbeat(31, true), false).await;
    assert_eq!(device.hold(endpoint).await.unwrap().latest(), None);
    device.send(METER, &measurement(31, 17.0, "W"), false).await;
    assert_eq!(
        device
            .hold(endpoint)
            .await
            .unwrap()
            .latest()
            .unwrap()
            .evidence(),
        watts(17.0)
    );
    device.stop().await;
}

#[tokio::test]
async fn reading_expiry_is_not_reversible_by_clock_correction() {
    let device = Device::meter().await;
    device.time.store(110, Ordering::SeqCst);
    let gap = device.latest().await.unwrap();
    assert_eq!(gap.observed_at(), at(110));
    assert_eq!(gap.freshness(at(110)), Freshness::Unavailable);
    device.time.store(30, Ordering::SeqCst);
    assert_eq!(device.latest().await, Some(gap));
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        0
    );
    device.send(STATUS, &heartbeat(30, true), false).await;
    device.send(METER, &measurement(30, 18.0, "W"), false).await;
    assert_eq!(device.latest().await, Some(gap));
    device.time.store(111, Ordering::SeqCst);
    device
        .send(METER, &measurement(111, 17.0, "W"), false)
        .await;
    assert_eq!(device.latest().await, Some(gap));
    device.send(STATUS, &heartbeat(111, true), false).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(17.0));
    device.stop().await;
}

#[tokio::test]
async fn bad_packets_after_clock_regression_cannot_leave_live_evidence() {
    for topic in [METER, STATUS] {
        let device = Device::meter().await;
        device.time.store(10, Ordering::SeqCst);
        device.send(topic, b"malformed", false).await;
        device.time.store(21, Ordering::SeqCst);
        device.send(STATUS, &heartbeat(21, true), false).await;
        let failed = device.latest().await.unwrap();
        assert_eq!(failed.observed_at(), at(20));
        assert_eq!(failed.freshness(at(21)), Freshness::Unavailable);
        device.send(METER, &measurement(21, 17.0, "W"), false).await;
        assert_eq!(device.latest().await.unwrap().evidence(), watts(17.0));
        device.stop().await;
    }
}

#[tokio::test]
async fn fresh_heartbeats_do_not_refresh_a_retained_sample() {
    let device = Device::meter().await;
    let original = device.latest().await.unwrap();
    device.time.store(80, Ordering::SeqCst);
    device.send(STATUS, &heartbeat(80, true), false).await;
    device.time.store(110, Ordering::SeqCst);
    device.send(METER, &measurement(20, 42.0, "W"), true).await;
    let stale = device.latest().await.unwrap();
    assert_eq!(stale, original);
    assert_eq!(stale.freshness(at(110)), Freshness::Stale);
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        0
    );
    device
        .send(METER, &measurement(110, 19.0, "W"), false)
        .await;
    let newer = device.latest().await.unwrap();
    assert_ne!(newer.id(), original.id());
    assert_eq!(newer.evidence(), watts(19.0));
    device.stop().await;
}

#[tokio::test]
async fn mapping_another_quantity_does_not_invent_a_live_reading() {
    let broker = Broker::start().await;
    let device = Mqtt {
        clock: Clock::new(|| at(30)),
        ..Mqtt::default()
    };
    let power = mapping(METER, Capability::Power);
    let total = mapping("shop/bench/total", Capability::Energy);
    let ids = request(SCOPE, STATUS, vec![power, total]).unwrap();
    device
        .configure(None, ids, connection(&broker, PASSWORD))
        .await
        .unwrap();
    let mut changes = device.updates().await;
    let mut session = broker.accept_unacked().await;
    assert_eq!(session.topics, [STATUS, METER, "shop/bench/total"]);
    session.publish(STATUS, &heartbeat(20, true), true).await;
    session
        .publish(METER, &measurement(20, 42.0, "W"), true)
        .await;
    session.ack().await;
    timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    let catalog = device.discover().await.unwrap().unwrap();
    assert_eq!(
        catalog.targets().collect::<Vec<_>>(),
        [target(Capability::Power)]
    );
    let energy = target(Capability::Energy).endpoint;
    assert_eq!(device.hold(energy).await.unwrap().latest(), None);
    session
        .publish("shop/bench/total", &measurement(21, 1500.0, "Wh"), false)
        .await;
    timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    let total = device.hold(energy).await.unwrap().latest().unwrap();
    assert_eq!(
        total.evidence(),
        Evidence::Measurement {
            unit: Unit::KilowattHours,
            reading: Reading::Available {
                value: Finite::new(1.5).unwrap(),
                target: None,
                quality: Quality::Measured
            },
        }
    );
    let power = device
        .hold(target(Capability::Power).endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(power.evidence(), watts(42.0));
    check_conflict(&device, &mut session, &mut changes, power, total).await;
    device.disable(source()).await.unwrap();
    session.assert_read_only().await;
}

async fn check_conflict(
    device: &Mqtt,
    session: &mut Session,
    changes: &mut watch::Receiver<Live>,
    power: Sample,
    total: Sample,
) {
    // Disagreement about the power sample does not retire energy.
    session
        .publish(METER, &measurement(20, 43.0, "W"), false)
        .await;
    timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    let healthy = device.discover().await.unwrap().unwrap();
    assert_eq!(
        healthy.targets().collect::<Vec<_>>(),
        [target(Capability::Energy)]
    );
    assert_eq!(
        device.hold(power.target().endpoint).await.err(),
        Some(DeviceError::Ambiguous)
    );
    let held = device.hold(total.target().endpoint).await.unwrap();
    assert_eq!(held.latest(), Some(total));
    assert_eq!(held.catalog(), &healthy);
    drop(held);
    session
        .publish(METER, &measurement(22, 20.0, "W"), false)
        .await;
    timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        2
    );
}
