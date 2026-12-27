use base64::{Engine as _, engine::general_purpose::STANDARD};
use esphome_client::types::{
    DisconnectRequest, GetTimeRequest, ListEntitiesSwitchResponse, PingRequest, PingResponse,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;
use peer::{ADDRESS, MAC};

#[test]
fn only_pinned_private_nodes_with_a_nonzero_key_are_allowed_and_debug_omits_secrets() {
    let key = STANDARD.encode([13; 32]);
    for ip in [
        [127, 0, 0, 1],
        [169, 254, 169, 254],
        [0; 4],
        [255; 4],
        [203, 0, 113, 1],
        [224, 0, 0, 1],
        [10, 1, 2, 255],
        [172, 16, 1, 0],
    ] {
        assert_eq!(
            Connection::new(ip.into(), MAC, &key).unwrap_err(),
            DeviceError::Forbidden
        );
    }
    for mac in [[0; 6], [1; 6]] {
        assert_eq!(
            Connection::new(ADDRESS, mac, &key).unwrap_err(),
            DeviceError::Forbidden
        );
    }
    for invalid in [
        String::new(),
        STANDARD.encode([0; 32]),
        STANDARD.encode([1; 31]),
        "!".repeat(44),
    ] {
        assert_eq!(
            Connection::new(ADDRESS, MAC, &invalid).unwrap_err(),
            DeviceError::Forbidden
        );
    }
    let settings = Connection::new(ADDRESS, MAC, &key).unwrap();
    assert_eq!(settings.address.port(), 6053);
    let diagnostic = format!("{settings:?}");
    assert!(!diagnostic.contains(&key)); // allow-text-assert: no encoded key
    assert!(!diagnostic.contains("13")); // allow-text-assert: no decoded key bytes
    assert!(!diagnostic.contains(&ADDRESS.to_string())); // allow-text-assert: no address
}

#[tokio::test]
async fn a_wrong_key_or_cleartext_peer_cannot_revive_a_binding() {
    let device = Device::meter().await;
    device.disconnect().await;
    let gap = device.latest().await.unwrap();
    assert_eq!(gap.freshness(at(30)), Freshness::Unavailable);
    let mut socket = device.node.socket().await;
    let mut hello = [0; 3];
    socket.read_exact(&mut hello).await.unwrap();
    assert_eq!(hello, [1, 0, 0]);
    // Reject a plausible plaintext HelloResponse, then retry with Noise.
    socket.write_all(&[0, 0, 2]).await.unwrap();
    assert!(matches!(
        device.node.handshake(7).await,
        Err(snow::Error::Decrypt)
    ));
    assert_eq!(device.discover().await, Err(DeviceError::Unavailable));
    assert_eq!(device.latest().await, Some(gap));
    let peer = device.node.subscribe(8, entity(Capability::Power)).await;
    *device.peer.lock().await = Some(peer);
    device.time.store(45, Ordering::SeqCst);
    device.send(state(42000.0)).await;
    assert_eq!(device.latest().await, Some(gap));
    device.send(state(3000.0)).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(3.0));
}

#[tokio::test]
async fn unsolicited_time_requests_do_not_require_core_or_change_the_node_clock() {
    let node = Node::start().await;
    let settings = node.connection(8);
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut session = node.handshake(8).await.unwrap();
        session.send(GetTimeRequest {}).await;
        session.hello(19).await;
        session.send(GetTimeRequest {}).await;
        session.info("02:03:04:05:06:07").await;
        session.expect(11).await;
        session.send(entity(Capability::Power)).await;
        session.done().await;
    });
    let [sensor]: [Sensor; 1] = found.unwrap().try_into().unwrap();
    assert_eq!(sensor.capability(), Some(Capability::Power));
}

#[tokio::test]
async fn refuse_unverified_node_and_incompatible_api_before_listing() {
    let node = Node::start().await;
    let settings = node.connection(8);
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut session = node.handshake(8).await.unwrap();
        session.hello(14).await;
        session.info("02:03:04:05:06:08").await;
        session.closed().await;
    });
    assert_eq!(found, Err(DeviceError::SourceChanged));
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut session = node.handshake(8).await.unwrap();
        session.hello(13).await;
        session.closed().await;
    });
    assert_eq!(found, Err(DeviceError::Unsupported));
}

#[tokio::test]
async fn discovery_requires_an_unambiguous_named_root_measurement_or_cumulative_counter() {
    let node = Node::start().await;
    let settings = node.connection(8);
    let power = entity(Capability::Power);
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut session = node.list(8).await;
        session.sync().await;
        session.send(ListEntitiesSwitchResponse::default()).await;
        for invalid in [
            Entity {
                device_id: 1,
                ..power.clone()
            },
            Entity {
                key: 1,
                state_class: 1,
                ..entity(Capability::Energy)
            },
            Entity {
                key: 2,
                unit_of_measurement: "kWh".into(),
                ..power.clone()
            },
            Entity {
                key: 3,
                disabled_by_default: true,
                ..power.clone()
            },
            Entity {
                key: 4,
                name: String::new(),
                ..power.clone()
            },
            Entity {
                key: 5,
                name: "wrong\0name".into(),
                ..power.clone()
            },
            Entity {
                key: 6,
                entity_category: 2,
                ..power.clone()
            },
            Entity {
                key: 7,
                name: "x".repeat(121),
                ..power.clone()
            },
        ] {
            session.send(invalid).await;
        }
        session.send(power).await;
        session.done().await;
    });
    let [sensor]: [Sensor; 1] = found.unwrap().try_into().unwrap();
    assert_eq!(sensor.capability(), Some(Capability::Power));
    let create = |ids: &[u128]| {
        Registration::new(
            source(),
            Uuid::from_u128(3).into(),
            Uuid::from_u128(4).into(),
            ids.iter()
                .map(|&id| (Uuid::from_u128(id).into(), sensor.clone()))
                .collect(),
        )
        .err()
    };
    assert_eq!(create(&[]), Some(DeviceError::Unsupported));
    assert_eq!(create(&[0]), Some(DeviceError::Unsupported));
    assert_eq!(create(&[5, 6]), Some(DeviceError::Ambiguous));
    assert_eq!(create(&[5, 5]), Some(DeviceError::Ambiguous));
}

#[tokio::test]
async fn distinct_keys_do_not_disambiguate_duplicate_setup_labels_or_object_ids() {
    let node = Node::start().await;
    let settings = node.connection(8);
    for (object, name) in [("", "Bench sensor"), ("meter", "Other")] {
        let (found, ()) = tokio::join!(settings.probe(), async {
            let mut session = node.list(8).await;
            let first = Entity {
                object_id: object.into(),
                ..entity(Capability::Power)
            };
            session.send(first.clone()).await;
            session
                .send(Entity {
                    key: 12,
                    name: name.into(),
                    ..first
                })
                .await;
            session.closed().await;
        });
        assert_eq!(found, Err(DeviceError::Ambiguous));
    }
}

#[tokio::test]
async fn malformed_or_incomplete_inventory_never_exposes_a_partial_selection() {
    let node = Node::start().await;
    let settings = node.connection(8);
    for bad in [vec![0, 16], vec![0, 16, 0, 12], vec![0, 16, 0, 1, 0xff]] {
        let (found, ()) = tokio::join!(settings.probe(), async {
            let mut session = node.list(8).await;
            session.send(entity(Capability::Power)).await;
            session.send_bytes(&bad).await;
            session.closed().await;
        });
        assert_eq!(found, Err(DeviceError::Unavailable));
    }
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut session = node.list(8).await;
        session.send(state(0.0)).await;
        session.closed().await;
    });
    assert_eq!(found, Err(DeviceError::Ambiguous));
    let (found, ()) = tokio::join!(settings.probe(), async {
        let mut session = node.list(8).await;
        for _ in 0..257 {
            session.send(ListEntitiesSwitchResponse::default()).await;
        }
        session.closed().await;
    });
    assert_eq!(found, Err(DeviceError::Unsupported));
}

#[tokio::test]
async fn malformed_unit_or_changed_object_id_on_a_reused_key_needs_new_review() {
    for changed in [
        Entity {
            unit_of_measurement: "V".into(),
            ..entity(Capability::Power)
        },
        Entity {
            object_id: "other".into(),
            ..entity(Capability::Power)
        },
    ] {
        let device = Device::meter().await;
        device.disconnect().await;
        let mut peer = device.node.list(8).await;
        peer.send(changed).await;
        peer.done().await;
        peer.closed().await;
        device.wait_error(DeviceError::SourceChanged).await;
        assert_eq!(
            device.hold(target(Capability::Power).endpoint).await.err(),
            Some(DeviceError::SourceChanged)
        );
    }
}

#[tokio::test]
async fn an_initial_gap_does_not_consume_the_cached_state_filter() {
    let device = Device::meter().await;
    device.disconnect().await;
    let peer = device.node.subscribe(8, entity(Capability::Power)).await;
    *device.peer.lock().await = Some(peer);
    device.time.store(31, Ordering::SeqCst);
    device
        .send(State {
            missing_state: true,
            ..state(0.0)
        })
        .await;
    device.time.store(32, Ordering::SeqCst);
    device.send(state(f32::NAN)).await;
    let gap = device.latest().await.unwrap();
    assert_eq!(gap.freshness(at(32)), Freshness::Unavailable);
    device.time.store(33, Ordering::SeqCst);
    device.send(state(42000.0)).await;
    assert_eq!(device.latest().await, Some(gap));
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        0
    );
    device.time.store(34, Ordering::SeqCst);
    device.send(state(4000.0)).await;
    let live = device.latest().await.unwrap();
    assert_eq!(live.evidence(), watts(4.0));
    assert_eq!(live.freshness(at(34)), Freshness::Fresh);
}

#[tokio::test]
async fn missing_invalid_and_stale_values_are_never_fresh_or_zero() {
    let device = Device::start(Capability::Power).await;
    assert_eq!(device.latest().await, None);
    device.send(state(42000.0)).await;
    let sample = device.latest().await.unwrap();
    device.time.store(109, Ordering::SeqCst);
    device
        .send(State {
            device_id: 1,
            ..state(0.0)
        })
        .await;
    device
        .send(State {
            key: 74,
            ..state(0.0)
        })
        .await;
    assert_eq!(device.latest().await, Some(sample));
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        1
    );
    device.time.store(110, Ordering::SeqCst);
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        0
    );
    assert_eq!(
        device.latest().await.unwrap().freshness(at(110)),
        Freshness::Stale
    );
    device.time.store(100, Ordering::SeqCst);
    device.send(state(9000.0)).await;
    assert_eq!(device.latest().await, Some(sample));
    assert_eq!(
        device.discover().await.unwrap().unwrap().targets().count(),
        0
    );
    device.time.store(110, Ordering::SeqCst);
    for invalid in [
        State {
            missing_state: true,
            ..state(0.0)
        },
        state(f32::NAN),
        state(-2.0),
    ] {
        device.time.fetch_add(1, Ordering::SeqCst);
        device.send(invalid).await;
        assert_eq!(
            device.latest().await.unwrap().freshness(at(120)),
            Freshness::Unavailable
        );
        device.time.fetch_add(1, Ordering::SeqCst);
        device.send(state(0.0)).await;
        assert_eq!(device.latest().await.unwrap().evidence(), watts(0.0));
    }
}

#[tokio::test]
async fn missed_pong_disconnects_even_with_an_incomplete_frame() {
    let device = Device::meter().await;
    let mut peer = device.peer.lock().await.take().unwrap();
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(15)).await;
    tokio::time::resume();
    peer.expect(7).await;
    peer.send(PingResponse {}).await;
    peer.sync().await;
    peer.socket.write_all(&[1, 0]).await.unwrap();
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    peer.expect(7).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    device.wait_error(DeviceError::Unavailable).await;
    assert_eq!(
        device.latest().await.unwrap().freshness(at(20)),
        Freshness::Unavailable
    );
}

#[tokio::test]
async fn a_configuration_hold_blocks_retirement_without_stalling_live_updates() {
    let device = Device::meter().await;
    let version = SourceVersion {
        revision: Uuid::from_u128(100).into(),
        ..source()
    };
    let mut different = device.node.connection(8);
    different.mac[1] = 9;
    let reused = registration(device.sensor.clone(), source(), 4);
    assert_eq!(
        device
            .adapter
            .prepare(admin(), Some(source()), reused, device.node.connection(9))
            .await
            .unwrap_err(),
        DeviceError::SourceChanged
    );
    let next = registration(device.sensor.clone(), version, 3);
    assert_eq!(
        device
            .adapter
            .prepare(admin(), Some(source()), next, different)
            .await
            .unwrap_err(),
        DeviceError::SourceChanged
    );
    assert_eq!(
        device
            .adapter
            .prepare_removal(admin(), version)
            .await
            .unwrap_err(),
        DeviceError::SourceChanged
    );
    let hold = device
        .hold(target(Capability::Power).endpoint)
        .await
        .unwrap();
    device.time.store(22, Ordering::SeqCst);
    device.send(state(3000.0)).await;
    assert_eq!(device.latest().await.unwrap().evidence(), watts(3.0));
    assert_eq!(hold.latest().unwrap().evidence(), watts(42.0));
    tokio::time::pause();
    assert_eq!(
        device
            .adapter
            .prepare_removal(admin(), source())
            .await
            .unwrap_err(),
        DeviceError::Unavailable
    );
    tokio::time::resume();
    drop(hold);
    device
        .adapter
        .prepare_removal(admin(), source())
        .await
        .unwrap()
        .apply();
    device.peer.into_inner().unwrap().closed().await;
    assert_eq!(device.adapter.discover().await, Ok(None));
}

#[tokio::test]
async fn abandoned_enablement_keeps_the_key_private_and_the_source_disabled() {
    let node = Node::start().await;
    let sensor = probe(&node, entity(Capability::Power)).await;
    let adapter = EspHome::default();
    let change = adapter
        .prepare(
            admin(),
            None,
            registration(sensor, source(), 3),
            node.connection(8),
        )
        .await
        .unwrap();
    let diagnostic = format!("{change:?}");
    assert!(!diagnostic.contains(&STANDARD.encode([8; 32]))); // allow-text-assert: no encoded key
    assert!(!diagnostic.contains("8, 8")); // allow-text-assert: no decoded key
    drop(change);
    assert_eq!(adapter.discover().await, Ok(None));
}

#[tokio::test]
async fn a_new_binding_cannot_slip_between_reverse_checks_and_retirement() {
    let workshop = Workshop::new(Device::meter().await, assignment(Capability::Power));
    let adapter = &workshop.fixture.adapter;
    let change = adapter.prepare_removal(admin(), source()).await.unwrap();
    tokio::time::pause();
    assert_eq!(
        workshop
            .devices
            .hold_edit(&workshop.grant, &workshop.admin, workshop.edit())
            .await
            .err(),
        Some(DeviceError::Unavailable)
    );
    tokio::time::resume();
    // A failed reverse check or cancelled change leaves the source intact.
    drop(change);
    let edit = workshop
        .devices
        .hold_edit(&workshop.grant, &workshop.admin, workshop.edit())
        .await
        .unwrap();
    assert_eq!(edit.edits(), [workshop.edit()]);
    drop(edit);

    let removal = adapter.prepare_removal(admin(), source()).await.unwrap();
    let pending = workshop
        .devices
        .hold_edit(&workshop.grant, &workshop.admin, workshop.edit());
    tokio::pin!(pending);
    assert!(futures_util::poll!(&mut pending).is_pending());
    removal.apply();
    assert_eq!(pending.await.err(), Some(DeviceError::SourceChanged));
}

#[tokio::test]
async fn unsolicited_rediscovery_or_disconnect_retires_live_evidence() {
    let device = Device::meter().await;
    let mut peer = device.peer.lock().await.take().unwrap();
    peer.send(entity(Capability::Power)).await;
    peer.closed().await;
    assert_eq!(device.discover().await, Err(DeviceError::SourceChanged));
    let device = Device::meter().await;
    let mut peer = device.peer.lock().await.take().unwrap();
    peer.send(DisconnectRequest::default()).await;
    peer.closed().await;
    assert_eq!(device.discover().await, Err(DeviceError::Unavailable));
    let mut peer = device.node.list(8).await;
    peer.send(PingRequest {}).await;
    peer.expect(8).await;
    peer.send(DisconnectRequest::default()).await;
    peer.closed().await;
    assert_eq!(
        device.latest().await.unwrap().freshness(at(20)),
        Freshness::Unavailable
    );
}
