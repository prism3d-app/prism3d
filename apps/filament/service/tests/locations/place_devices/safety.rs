use super::*;
use filament_service::place_climate::Sensors;
use prism3d_contracts::host::source_bindings_v1::{
    BindingPresence, SourceBindings, bind_source_bindings,
};
use prism3d_home_assistant::{HomeAssistantMonitor, manual_routes};
use tokio::net::TcpListener;
use tokio::time::{Duration, timeout};

#[tokio::test]
async fn a_relink_even_to_the_same_meter_starts_a_new_interval_and_invalidates_the_old_review() {
    let role = Capability::Power;
    let core = Core::start(role).await;
    let w = &core.workshop;
    let row = bind(w, &core.devices, role).await;
    let relink = BindingEdit {
        expected: Some(row.revision),
        ..create(role)
    };
    let change = core.devices.edit(&w.admin, relink).await.unwrap();
    let next = change.opened.unwrap();
    assert_eq!(
        change.closed,
        Some(Assignment {
            until: Some(next.from),
            ..row
        })
    );
    assert_ne!(next.revision, row.revision);
    assert_eq!(next.endpoint, row.endpoint);
    let restarted = Core::register(&w.inventory.pool, core.adapter.clone());
    for stale in [create(role), relink, detach(row)] {
        assert_eq!(
            restarted.edit(&w.admin, stale).await,
            Err(DeviceError::BindingChanged)
        );
    }
    assert_eq!(
        restarted.assignment(&w.admin, dryer(), role).await,
        Ok(Some(next))
    );
    let second = next.from.timestamp() + 1;
    core.time.store(second, Ordering::SeqCst);
    let read = || restarted.current(&w.user, dryer(), role);
    assert_eq!(read().await, Ok(PlaceReading::Waiting));
    core.peer
        .change(|peer| peer.states[0]["last_reported"] = json!(at(second)));
    core.adapter.provider().refresh().await.unwrap();
    assert_eq!(
        read().await,
        Ok(observed(
            second,
            Unit::Watts,
            available(42.),
            Freshness::Fresh
        ))
    );
    assert!(core.peer.core.lock().unwrap().handoffs().is_empty());
}

#[tokio::test]
async fn rotating_a_credential_invalidates_discovery_and_samples_not_the_assignment() {
    let role = Capability::Temperature;
    let core = Core::start(role).await;
    let w = &core.workshop;
    let row = bind(w, &core.devices, role).await;
    host_write!(
        &w.host.pool,
        sqlx::query("update home_assistant_connection set revision=$1,access_token='rotated'")
            .bind(Uuid::from_u128(70))
    );
    let read = || core.devices.current(&w.user, dryer(), role);
    assert_eq!(read().await, Err(DeviceError::SourceChanged));
    core.peer.change(|peer| peer.token = "rotated");
    core.adapter.provider().refresh().await.unwrap();
    assert_eq!(read().await, Ok(PlaceReading::Waiting));
    let stale = BindingEdit {
        expected: Some(row.revision),
        ..create(role)
    };
    assert_eq!(
        core.devices.edit(&w.admin, stale).await,
        Err(DeviceError::SourceChanged)
    );
    core.time.store(26, Ordering::SeqCst);
    core.peer
        .change(|peer| peer.states[0]["last_reported"] = json!(at(26)));
    core.adapter.provider().refresh().await.unwrap();
    assert_eq!(
        read().await,
        Ok(observed(
            26,
            Unit::Celsius,
            available(20.),
            Freshness::Fresh
        ))
    );
    assert_eq!(
        core.devices.assignment(&w.admin, dryer(), role).await,
        Ok(Some(row))
    );
}

#[tokio::test]
async fn a_new_generation_cannot_mix_meters_or_reuse_a_sample_and_enabled_pairs_are_immutable() {
    let w = Workshop::new().await;
    let power = Arc::new(Adapter::new(Capability::Power));
    let devices = w.direct(power.clone());
    let row = bind(&w, &devices, Capability::Power).await;
    let counter = Arc::new(Adapter::with_reading(
        Capability::Energy,
        Evidence::Measurement {
            unit: Unit::KilowattHours,
            reading: available(1.5),
        },
    ));
    let energy = w.direct(counter.clone());
    counter.event(Event::ReplaceGeneration).await;
    let mut edit = create(Capability::Energy);
    edit.selection = Some(counter.0.lock().unwrap().selected);
    assert_eq!(
        energy.edit(&w.admin, edit).await,
        Err(DeviceError::BindingChanged)
    );
    power.event(Event::ReplaceGeneration).await;
    assert_eq!(
        devices.current(&w.user, dryer(), Capability::Power).await,
        Err(DeviceError::SourceChanged)
    );
    let mut replacement = BindingEdit {
        expected: Some(row.revision),
        ..create(Capability::Power)
    };
    assert_eq!(
        devices.edit(&w.admin, replacement).await,
        Err(DeviceError::SourceChanged)
    );
    replacement.selection = Some(power.0.lock().unwrap().selected);
    let watts = devices
        .edit(&w.admin, replacement)
        .await
        .unwrap()
        .opened
        .unwrap();
    let kwh = energy.edit(&w.admin, edit).await.unwrap().opened.unwrap();
    owner_sql!(
        &w.inventory.pool,
        sqlx::query(
            "insert into dryer_settings(place_id,start_watts,standby_watts,start_seconds,stop_seconds,detector,ordered_inputs)
             values ($1,20,2,1,1,'{}',true)"
        ).bind(Uuid::from(dryer())),
        execute
    ).unwrap();
    for (port, saved) in [(devices, watts), (energy, kwh)] {
        assert_eq!(
            port.edit(&w.admin, detach(saved)).await,
            Err(DeviceError::BindingChanged)
        );
        assert_eq!(
            port.assignment(&w.admin, dryer(), saved.endpoint.channel.capability)
                .await,
            Ok(Some(saved))
        );
    }
    assert!(power.sent().is_empty());
    assert!(counter.sent().is_empty());
}

#[tokio::test]
async fn a_dormant_assignment_can_be_detached_without_its_replaced_provider() {
    let w = Workshop::new().await;
    let meter = Arc::new(Adapter::new(Capability::Power));
    let devices = w.direct(meter.clone());
    let row = bind(&w, &devices, Capability::Power).await;
    meter.0.lock().unwrap().configured = false;
    assert_eq!(devices.discover(&w.admin).await, Ok(None));
    assert_eq!(
        devices.current(&w.user, dryer(), Capability::Power).await,
        Err(DeviceError::SourceChanged)
    );
    let (grant, access) = bind_source_bindings();
    let reverse = Sensors::new(w.inventory.pool.clone(), access);
    let probe = || reverse.binding_presence(&grant, row.endpoint.source);
    assert_eq!(probe().await, Ok(BindingPresence::Bound));
    assert_eq!(
        reverse
            .binding_presence(&grant, Uuid::from_u128(44).into())
            .await,
        Ok(BindingPresence::Clear)
    );
    assert_eq!(
        devices
            .assignment(&w.admin, dryer(), Capability::Power)
            .await,
        Ok(Some(row))
    );
    let change = devices.edit(&w.admin, detach(row)).await.unwrap();
    assert_eq!(change.opened, None);
    assert_eq!(change.closed.unwrap().key(), row.key());
    assert_eq!(probe().await, Ok(BindingPresence::Clear));
    assert_eq!(
        devices.current(&w.user, dryer(), Capability::Power).await,
        Ok(PlaceReading::Unbound)
    );
}

#[tokio::test]
async fn host_removal_sees_the_offline_channel_and_invalidates_a_probe_after_detach() {
    let role = Capability::Power;
    let core = Core::start(role).await;
    let w = &core.workshop;
    let row = bind(w, &core.devices, role).await;
    core.peer.change(|peer| peer.fault = Fault::Disconnect);
    let (grant, access) = bind_source_bindings();
    let sensors = Arc::new(Sensors::new(w.inventory.pool.clone(), access));
    let monitor = HomeAssistantMonitor::start_with_filament(&w.host.pool, sensors, grant)
        .await
        .unwrap();
    let app = manual_routes(w.host.clone(), monitor);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let settings = format!("http://{address}/api/settings/home-assistant");
    let url = format!("{settings}?revision={}", Uuid::from_u128(2));
    let client = reqwest::Client::new();
    let headers = fixture::headers(&w.host, 10).await;
    let remove = || client.delete(&url).headers(headers.clone()).send();
    let blocked = remove().await.unwrap();
    assert_eq!(blocked.status(), 409);
    let refusal: serde_json::Value = blocked.json().await.unwrap();
    assert_eq!(refusal["code"], "home_assistant_climate_bound");
    assert_eq!(
        core.devices.assignment(&w.admin, dryer(), role).await,
        Ok(Some(row))
    );
    core.devices.edit(&w.admin, detach(row)).await.unwrap();
    // Only capability discovery uses the full registry. Disarm before
    // reconnecting the monitor and before discovery's second registry read.
    core.peer.change(|peer| peer.fault = Fault::Healthy);
    let pause = core.peer.pause("config/entity_registry/list");
    let reconnect_and_remove = async {
        pause.waiting.notified().await;
        core.peer.change(|peer| peer.wait_at = None);
        let reconnect = client
            .post(format!("{settings}/test"))
            .headers(headers.clone())
            .json(&json!({"url":core.peer.address}))
            .send()
            .await
            .unwrap();
        assert_eq!(reconnect.status(), 204);
        assert_eq!(remove().await.unwrap().status(), 204);
        pause.resume.notify_one();
    };
    let (probe, ()) = timeout(Duration::from_secs(10), async {
        tokio::join!(core.devices.discover(&w.admin), reconnect_and_remove)
    })
    .await
    .expect("discovery must finish after concurrent reconnect and removal");
    assert_eq!(probe, Err(DeviceError::SourceChanged));
    assert_eq!(core.devices.discover(&w.admin).await, Ok(None));
    assert_eq!(
        core.devices.edit(&w.admin, create(role)).await,
        Err(DeviceError::SourceChanged)
    );
    task.abort();
    assert!(core.peer.core.lock().unwrap().handoffs().is_empty());
}

#[tokio::test]
async fn discovery_does_not_hold_the_host_writer_or_return_targets_to_a_revoked_admin() {
    let core = Core::start(Capability::Power).await;
    let pause = core.peer.pause("get_states");
    let w = &core.workshop;
    let (result, ()) = tokio::join!(core.devices.discover(&w.admin), async {
        timeout(Duration::from_secs(5), pause.waiting.notified())
            .await
            .unwrap();
        w.revoke().await;
        pause.resume.notify_one();
    });
    assert_eq!(result, Err(DeviceError::Forbidden));
    assert_eq!(
        core.devices.edit(&w.admin, create(Capability::Power)).await,
        Err(DeviceError::Forbidden)
    );
    assert!(core.peer.core.lock().unwrap().handoffs().is_empty());
}
