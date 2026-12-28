use super::*;

#[tokio::test]
async fn the_binary_sends_measured_watts_from_the_existing_meter_monitor_without_a_camera() {
    let mut w = Installed::start(Capability::Power, HostDatabase::start().await).await;
    w.connect().await;
    w.save(&w.selection().await).await;
    w.card("power", "42").await;

    let settings = format!("{}/api/settings/notifications", w.base);
    let source = read_json(&w.admin, &settings).await;
    for name in ["Selected", "Not selected"] {
        let added = w.admin.put(&settings).json(&json!({
            "action": "add", "name": name, "enabled": true,
            "target": {"provider": "home_assistant", "source_revision": source["source_revision"]}
        })).send().await.unwrap();
        assert_eq!(added.status(), StatusCode::NO_CONTENT);
    }
    let destinations = read_json(&w.admin, &settings).await;
    let selected = destinations["destinations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "Selected")
        .unwrap();
    let alerts = format!("{}/api/printers/power-alerts", w.base);
    let before = read_json(&w.admin, &alerts).await;
    assert!(before[0]["policy"].is_null());
    let meter = &before[0]["meter"];
    assert_eq!(meter["name"], "Bench plug");
    let saved = w
        .admin
        .put(format!("{alerts}/{}", w.printer))
        .json(&json!({
            "revision": null,
            "configuration": {
                "binding": meter["binding"], "source_revision": meter["source_revision"],
                "threshold": 25, "message": "{printer}: {watts} W",
                "destinations": [{"id": selected["id"], "revision": selected["revision"]}]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), StatusCode::OK);

    // The release does not run a second poller for alerts. Wait for the
    // regular meter refresh of its simulated Core (30 seconds).
    let sent = timeout(Duration::from_secs(40), notification(&w.peer))
        .await
        .unwrap();
    assert_eq!(sent["type"], "call_service");
    assert_eq!(sent["domain"], "persistent_notification");
    assert_eq!(sent["service"], "create");
    assert_eq!(
        sent["service_data"],
        json!({"message": "Offline printer: 42 W"})
    );
    startup::stop(&mut w.server).await;
    assert_eq!(w.peer.core.lock().unwrap().sent.as_slice(), &[sent]);
}

async fn notification(peer: &Peer) -> Value {
    loop {
        if let Some(first) = peer.core.lock().unwrap().sent.first().cloned() {
            return first;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
