use super::*;

#[tokio::test]
async fn refuses_unsafe_destinations_and_malformed_codes_before_io() {
    for address in [
        "192.168.0.1:0",
        "192.168.0.1:443",
        "192.168.0.0:1234",
        "192.168.0.255:1234",
        "0.0.0.0:1234",
        "8.8.8.8:1234",
        "127.0.0.1:1234",
        "169.254.169.254:8080",
        "224.0.0.251:5353",
    ] {
        assert_eq!(
            Connection::new(address.parse().unwrap()).err(),
            Some(Error::InvalidTarget)
        );
    }
    let address = "10.1.0.2:51826".parse().unwrap();
    assert_eq!(Connection::new(address).unwrap().0, address);
    let peer = Accessory::new(database(vec![])).await;
    for code in [
        "",
        "534-17-482",
        "12345678",
        "87654321",
        "77777777",
        "invalid!",
    ] {
        assert_eq!(
            admin()
                .pair(registration(), peer.connection, code, &key())
                .await,
            Err(Error::Rejected)
        );
    }
    let invalid = Registration {
        generation: Uuid::nil().into(),
        ..registration()
    };
    assert_eq!(
        admin().pair(invalid, peer.connection, PIN, &key()).await,
        Err(Error::InvalidTarget)
    );
    assert_eq!(peer.state.lock().await.controller, None);
}

#[tokio::test]
async fn debug_and_sealed_storage_expose_no_credentials_and_reject_swaps() {
    let d = Device::new(vec![temperature()]).await;
    d.poll(20).await;
    let mut saved = d.snapshot().await;
    let endpoint = d.accessory.connection;
    let pairing = Pairing::open(registration(), endpoint, &key(), &saved).unwrap();
    assert_eq!(format!("{pairing:?}"), "Pairing(..)");
    assert_eq!(format!("{:?}", d.adapter), "HomeKit(..)");
    let clear = serde_json::to_value(&pairing).unwrap();
    assert_eq!(clear.get("code"), None);
    let seed = clear["seed"].to_string();
    assert!(!String::from_utf8_lossy(&saved).contains(&seed)); // allow-text-assert: private seed must be absent
    let wrong = SettingsKey::from_hex(&"ab".repeat(32)).unwrap();
    let other = Connection::new("192.168.0.7:51826".parse().unwrap()).unwrap();
    let ids = Registration {
        channel: Uuid::new_v4().into(),
        ..registration()
    };
    for (registration, connection, key) in [
        (registration(), endpoint, wrong),
        (ids, endpoint, key()),
        (registration(), other, key()),
    ] {
        assert_eq!(
            HomeKit::restore(registration, connection, &key, &saved).unwrap_err(),
            Error::Credentials
        );
    }
    saved[16] ^= 1;
    assert_eq!(
        HomeKit::restore(registration(), endpoint, &key(), &saved).unwrap_err(),
        Error::Credentials
    );
    assert_eq!(
        HomeKit::restore(registration(), endpoint, &key(), &[0; 4097]).unwrap_err(),
        Error::Credentials
    );
}

#[tokio::test]
async fn source_hold_excludes_revocation_and_invented_channels_are_not_bindable() {
    let d = Device::new(vec![temperature()]).await;
    d.poll(20).await;
    for kind in [RelativeHumidity, Capability::Switch, Capability::Power] {
        assert_eq!(
            d.hold(target(kind).endpoint).await.err(),
            Some(DeviceError::SourceChanged)
        );
    }
    let hold = d.hold(target(Temperature).endpoint).await.unwrap();
    let permit = admin();
    let revoke = permit.removal(&d.adapter, source(), no_owners());
    tokio::pin!(revoke);
    assert!(futures_util::poll!(&mut revoke).is_pending());
    assert_eq!(
        hold.latest().unwrap().evidence(),
        measurement(Unit::Celsius, 21.5)
    );
    drop(hold);
    revoke.await.unwrap().revoke();
    assert_eq!(d.discover().await, Ok(None));
}

#[tokio::test]
async fn discovering_one_healthy_sensor_never_advertises_invalid_or_missing_peers() {
    let d = Device::new(vec![temperature(), humidity()]).await;
    assert_eq!(d.poll(20).await.samples.len(), 2);
    let mut invalid = humidity();
    invalid["characteristics"][0]["value"] = json!(101);
    let mut inactive = humidity();
    inactive["characteristics"]
        .as_array_mut()
        .unwrap()
        .push(json!({"iid":9,"type":"75","perms":["pr"],"format":"bool","value":false}));
    let mut fault = humidity();
    fault["characteristics"]
        .as_array_mut()
        .unwrap()
        .push(json!({"iid":9,"type":"77","perms":["pr"],"format":"uint8","value":1}));
    let mut unit = humidity();
    unit["characteristics"][0]["unit"] = json!("fahrenheit");
    for service in [
        invalid,
        inactive,
        fault,
        unit,
        json!({"type":"49","iid":50,"characteristics":[]}),
    ] {
        d.accessory.state.lock().await.database = database(vec![temperature(), service]);
        d.time.fetch_add(1, Ordering::SeqCst);
        let catalog = d.discover().await.unwrap().unwrap();
        assert_eq!(catalog.targets().collect::<Vec<_>>(), [target(Temperature)]);
        let held = d.hold(target(RelativeHumidity).endpoint).await.unwrap();
        assert_eq!(
            held.latest().unwrap().evidence(),
            Evidence::Measurement {
                unit: Unit::Percent,
                reading: Reading::Unavailable
            }
        );
    }
}

#[test]
fn bridges_multiple_channels_and_unreadable_characteristics_are_not_accepted_as_direct_sensors() {
    let parse =
        |database: Value| sensors::parse(&serde_json::to_vec(&database).unwrap(), &mut None).err();
    assert_eq!(
        parse(json!({"accessories":[{"aid":1,"services":[]},{"aid":2,"services":[]}]})),
        Some(DeviceError::Unsupported)
    );
    assert_eq!(
        parse(json!({"accessories":[{"aid":2,"services":[]}]})),
        Some(DeviceError::SourceChanged)
    );
    assert_eq!(parse(json!({})), Some(DeviceError::InvalidReading));
    let mut duplicate = temperature();
    duplicate["iid"] = json!(10);
    duplicate["characteristics"][0]["iid"] = json!(11);
    assert_eq!(
        parse(database(vec![temperature(), duplicate])),
        Some(DeviceError::Ambiguous)
    );
    let mut unsupported = temperature();
    unsupported["characteristics"][0]["perms"] = json!(["pw"]);
    let mut registry = None;
    let bytes = serde_json::to_vec(&database(vec![unsupported])).unwrap();
    assert!(sensors::parse(&bytes, &mut registry).unwrap().is_empty());
    assert!(registry.is_none());
}

#[test]
fn http_rejects_redirects_ambiguous_lengths_bad_chunks_and_oversized_responses() {
    let parse = |frame: &str| wire::response(frame.as_bytes(), wire::JSON);
    let message = |input: &str| {
        parse(&format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/hap+json\r\n{input}"
        ))
    };
    assert_eq!(
        parse("HTTP/1.1 302 Found\r\nLocation: /\r\n\r\n"),
        Err(Error::InvalidResponse)
    );
    assert_eq!(parse("HTTP/1.1 200 O"), Ok(None));
    for invalid in [
        "Content-Length: 99999\r\n\r\n",
        "Content-Length: 1\r\nContent-Length: 2\r\n\r\n",
        "Transfer-Encoding: gzip\r\n\r\n",
        "Transfer-Encoding: chunked\r\n\r\n10001\r\n",
        "Transfer-Encoding: chunked\r\n\r\n1\r\nx..\r\n",
        "Content-Length: 1\r\n\r\nAB",
    ] {
        assert_eq!(message(invalid), Err(Error::InvalidResponse));
    }
    for partial in ["1", "1\r\nx", "1\r\nx\r\n0\r\n", "5\r\na"] {
        assert_eq!(
            message(&format!("Transfer-Encoding: chunked\r\n\r\n{partial}")),
            Ok(None)
        );
    }
    assert_eq!(
        message("Content-Length: 3\r\n\r\nabc"),
        Ok(Some(b"abc".to_vec()))
    );
}

#[tokio::test]
async fn oversized_or_incomplete_pairing_responses_never_establish_a_session() {
    use std::net::{Ipv4Addr, SocketAddrV4};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, listener.local_addr().unwrap().port());
    for (bytes, failure) in [
        (format!("HTTP/1.1 200 OK\r\nContent-Type: application/pairing+tlv8\r\nContent-Length: 4097\r\n\r\n{}", "A".repeat(4097)).into_bytes(), Error::InvalidResponse),
        (b"HTTP/1.1 200 OK\r\n".to_vec(), Error::Unavailable),
        (b"HTTP/1.1 200 OK\r\nContent-Type: application/pairing+tlv8\r\nContent-Length: 3\r\n\r\n\x06\x01\x02".to_vec(), Error::InvalidResponse),
    ] {
        let reply = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert_ne!(socket.read(&mut [0;512]).await.unwrap(),0);
            socket.write_all(&bytes).await.unwrap();
        };
        let permit = admin();
        let vault = key();
        let (outcome, ()) = tokio::join!(permit.pair(registration(),Connection(address),PIN,&vault),reply);
        assert_eq!(outcome,Err(failure));
    }
}
