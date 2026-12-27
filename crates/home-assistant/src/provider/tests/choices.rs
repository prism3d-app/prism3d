use super::*;

#[tokio::test]
async fn power_picker_returns_labelled_registry_ids_and_original_readings_without_credentials() {
    let fixture = meter().await;
    fixture.peer.change(|core| {
        core.registry[0]["name"] = json!(" Draw ");
        core.states[0]["attributes"]["friendly_name"] = json!("Other label");
        let device = Uuid::from_u128(4);
        core.registry.extend([
            json!({"device_id":device,"id":Uuid::from_u128(6),"entity_id":"switch.outlet"}),
            json!({"device_id":device,"id":Uuid::from_u128(7),"entity_id":"sensor.energy","original_name":"Total"}),
            json!({"device_id":device,"id":Uuid::from_u128(8),"entity_id":"sensor.humidity"}),
            json!({"device_id":device,"id":Uuid::from_u128(9),"entity_id":"sensor.volts"}),
            json!({"device_id":Uuid::from_u128(42),"id":Uuid::from_u128(10),"entity_id":"switch.missing"}),
        ]);
        core.states.extend([
            json!({"entity_id":"switch.outlet","state":"off","attributes":{"friendly_name":" Outlet "}}),
            json!({"entity_id":"sensor.energy","state":"1500","attributes":{
                "device_class":"energy","state_class":"total","unit_of_measurement":"Wh"
            }}),
            json!({"entity_id":"sensor.humidity","state":"45","attributes":{
                "device_class":"humidity","unit_of_measurement":"%"
            }}),
            json!({"entity_id":"sensor.volts","state":"240","attributes":{
                "device_class":"power","unit_of_measurement":"V"
            }}),
            json!({"entity_id":"switch.missing","state":"on","attributes":{}}),
        ]);
    });
    let adapter = fixture.adapter.read().await;
    let choices = adapter.power_choices().await.unwrap().unwrap();
    let expected = target(Capability::Power);
    assert_eq!(choices.source, fixture.peer.address);
    assert_eq!(choices.version.source, expected.endpoint.source);
    assert_eq!(choices.version.revision, expected.revision);
    assert_eq!(choices.generation, expected.endpoint.generation);
    assert_eq!(
        json!(choices.devices),
        json!([{
            "id":"00000000-0000-0000-0000-000000000004","name":"Bench plug","area":"Workshop",
            "entities":[
                {"id":"00000000-0000-0000-0000-000000000005","name":"Draw","kind":"power","state":"0.042","unit":"kW"},
                {"id":"00000000-0000-0000-0000-000000000006","name":"Outlet","kind":"plug_state","state":"off","unit":null},
                {"id":"00000000-0000-0000-0000-000000000007","name":"Total","kind":"energy","state":"1500","unit":"Wh"}
            ]
        }])
    );
    assert!(fixture.sent().is_empty());
}

#[tokio::test]
async fn power_picker_rejects_unverified_or_ambiguous_snapshots_and_recovers() {
    let fixture = outlet().await;
    let adapter = fixture.adapter.read().await;
    for (fault, expected) in [
        (Fault::Reject, DeviceError::Unavailable),
        (Fault::DuplicateRegistry, DeviceError::Ambiguous),
        (Fault::DuplicateState, DeviceError::Ambiguous),
        (Fault::DuplicateDevice, DeviceError::Ambiguous),
        (Fault::OversizedAreas, DeviceError::Unavailable),
        (Fault::ChangeOwner, DeviceError::SourceChanged),
    ] {
        fixture.peer.change(|core| core.fault = fault);
        assert_eq!(adapter.power_choices().await.err(), Some(expected));
    }
    fixture.peer.change(|core| {
        core.fault = Fault::Healthy;
        core.registry[0]["entity_id"] = json!("switch.renamed");
        core.states[0]["entity_id"] = json!("switch.renamed");
    });
    let choices = adapter.power_choices().await.unwrap().unwrap();
    assert!(choices.devices[0].supports(
        &Uuid::from_u128(5).to_string(),
        crate::devices::Kind::PlugState
    ));
}

#[tokio::test]
async fn two_entries_cannot_claim_the_same_switch_name() {
    let fixture = outlet().await;
    fixture.peer.change(|core| {
        core.registry.push(json!({
            "device_id":Uuid::from_u128(4),"id":Uuid::from_u128(6),"entity_id":"switch.outlet"
        }));
    });
    let adapter = fixture.adapter.read().await;
    assert_eq!(
        adapter.power_choices().await.err(),
        Some(DeviceError::Ambiguous)
    );
}

#[tokio::test]
async fn refresh_cannot_overtake_a_picker_waiting_for_labels() {
    let fixture = meter().await;
    let adapter = fixture.adapter.read().await;
    let pause = fixture.peer.pause("config/device_registry/list");
    let (choices, ()) = tokio::join!(adapter.power_choices(), async {
        pause.waiting.notified().await;
        tokio::time::pause();
        let (refresh, ()) = tokio::join!(
            biased;
            adapter.refresh(),
            tokio::time::advance(Duration::from_secs(6))
        );
        tokio::time::resume();
        assert_eq!(refresh, Err(DeviceError::Unavailable));
        pause.resume.notify_one();
    });
    assert_eq!(choices.unwrap().unwrap().devices.len(), 1);
    let catalog = adapter.refresh().await.unwrap().unwrap();
    assert_eq!(
        catalog.targets().collect::<Vec<_>>(),
        [target(Capability::Power)]
    );
}

#[tokio::test]
async fn credential_rotation_during_label_discovery_discards_the_whole_picker() {
    let fixture = meter().await;
    let adapter = fixture.adapter.read().await;
    let pause = fixture.peer.pause("config/area_registry/list");
    let (result, revision) = tokio::join!(adapter.power_choices(), async {
        pause.waiting.notified().await;
        let revision = fixture.rotate().await;
        pause.resume.notify_one();
        revision
    });
    assert_eq!(result.err(), Some(DeviceError::SourceChanged));
    fixture.peer.change(|core| core.wait_at = None);
    let current = adapter.power_choices().await.unwrap().unwrap();
    assert_eq!(current.version.revision, revision.into());
}

#[tokio::test]
async fn installed_generation_survives_restart_and_rotation_but_not_replacing_the_source() {
    let fixture = meter().await;
    let pool = &fixture.db.pool;
    let initial = HomeAssistantDevices::installed(pool.clone())
        .power_choices()
        .await
        .unwrap()
        .unwrap();
    let adapter = HomeAssistantDevices::installed(pool.clone());
    let catalog = adapter.refresh().await.unwrap().unwrap();
    let endpoint = catalog.targets().next().unwrap().endpoint;
    assert_eq!(initial.generation, endpoint.generation);
    assert_eq!(initial.version.source, endpoint.source);
    let revision = fixture.rotate().await;
    let rotated = adapter.power_choices().await.unwrap().unwrap();
    assert_eq!(rotated.version.revision, revision.into());
    assert_eq!(rotated.version.source, initial.version.source);
    assert_eq!(rotated.generation, initial.generation);
    let catalog = adapter.refresh().await.unwrap().unwrap();
    assert_eq!(catalog.targets().next().unwrap().endpoint, endpoint);
    let held = adapter.hold(endpoint).await.unwrap();
    assert_eq!(held.catalog(), &catalog);
    drop(held);

    let other = Peer::start(Capability::Power, "/api/websocket").await;
    other.change(|core| core.token = "rotated");
    fixture.replace(&other.address, revision).await;
    let replaced = adapter.power_choices().await.unwrap().unwrap();
    assert_eq!(replaced.source, other.address);
    assert_ne!(replaced.version.source, initial.version.source);
    assert_ne!(replaced.generation, initial.generation);
    let catalog = adapter.refresh().await.unwrap().unwrap();
    let current = catalog.targets().next().unwrap().endpoint;
    assert_eq!(current.generation, replaced.generation);
    assert_eq!(
        adapter.hold(endpoint).await.err(),
        Some(DeviceError::SourceChanged)
    );
    let stale = Endpoint {
        generation: initial.generation,
        ..current
    };
    assert_eq!(
        adapter.hold(stale).await.err(),
        Some(DeviceError::SourceChanged)
    );
}
