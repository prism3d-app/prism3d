use super::*;

#[tokio::test]
async fn sqlite_host_enforces_create_only_before_a_probe() {
    let mut w = Installed::new(Capability::Power).await;
    crate::saved_connection::check_create_only(w.admin, &w.base).await;
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn sqlite_host_enforces_create_only_through_commit() {
    let mut w = Installed::new(Capability::Power).await;
    crate::saved_connection::check_competing_create(w.admin, &w.base).await;
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn a_busy_host_cannot_serve_a_cached_card_or_authorize_an_outlet() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    w.save(&w.selection().await).await;
    let card = w.card("plug_state", "off").await;
    let locked = w.host.pool.begin_fence().await.unwrap();
    let read = w.admin.get(format!("{}{READINGS}", w.base)).send();
    let (snapshot, command) = tokio::join!(read, w.switch(&card));
    assert_eq!(snapshot.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(command.status(), StatusCode::SERVICE_UNAVAILABLE);
    drop(locked);
    assert_eq!(w.card("plug_state", "off").await, card);
    assert!(w.sent().is_empty());
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn stale_reports_and_replaced_printers_require_review_not_a_command() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    w.peer.change(|core| core.report_on_read = false);
    let selection = w.selection().await;
    let link = w.save(&selection).await;
    let unavailable = w.card("plug_state", "unavailable").await;
    assert!(unavailable["revision"].is_null());
    assert_eq!(w.switch(&link).await.status(), StatusCode::CONFLICT);

    w.peer.change(|core| core.report_on_read = true);
    w.connect().await;
    let fresh = w.card("plug_state", "off").await;
    crate::machines_sql!(
        &w.machines.pool,
        sqlx::query("update printers set connection_revision=$1").bind(Uuid::new_v4()),
        execute
    )
    .unwrap();
    assert_eq!(w.switch(&fresh).await.status(), StatusCode::CONFLICT);
    let current = w.selection().await;
    let edit = w
        .admin
        .put(w.binding(w.printer))
        .query(&[("revision", link["revision"].as_str().unwrap())])
        .json(&current)
        .send()
        .await
        .unwrap();
    assert_eq!(edit.status(), StatusCode::CONFLICT);
    assert_eq!(w.detach(&link).await, StatusCode::NO_CONTENT);
    assert!(w.sent().is_empty());
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn ambiguous_discovery_outage_and_revocation_never_disclose_the_picker() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    let url = format!("{}{POWER}/devices", w.base);
    for (fault, status) in [
        (Fault::DuplicateRegistry, StatusCode::CONFLICT),
        (Fault::Disconnect, StatusCode::SERVICE_UNAVAILABLE),
    ] {
        w.peer.change(|core| core.fault = fault);
        assert_eq!(w.admin.get(&url).send().await.unwrap().status(), status);
    }
    w.peer.change(|core| core.fault = Fault::Healthy);
    let pause = w.peer.pause("config/area_registry/list");
    let revoke = async {
        timeout(Duration::from_secs(5), pause.waiting.notified())
            .await
            .unwrap();
        sqlx::query("update profiles set access_version=access_version+1")
            .execute(w.host.pool.sqlite().unwrap())
            .await
            .unwrap();
        pause.resume.notify_one();
    };
    let (reply, ()) = tokio::join!(w.admin.get(url).send(), revoke);
    assert_eq!(reply.unwrap().status(), StatusCode::FORBIDDEN);
    assert!(w.sent().is_empty());
    startup::stop(&mut w.server).await;
}

#[tokio::test]
async fn a_meter_counter_and_off_command_use_normalized_units_and_an_absolute_wire_state() {
    let mut w = Installed::new(Capability::Switch).await;
    w.connect().await;
    w.peer.change(|core| {
        core.states[0]["state"] = json!("on");
        core.registry.push(json!({"device_id":Uuid::from_u128(4),"id":Uuid::from_u128(6),"entity_id":"sensor.energy"}));
        core.states.push(json!({"entity_id":"sensor.energy","state":"1500","attributes":{
            "device_class":"energy","state_class":"total_increasing","unit_of_measurement":"Wh"
        }}));
    });
    let link = w.save(&w.selection().await).await;
    let card = w
        .card_with(&[("plug_state", "on"), ("energy", "1.5")])
        .await;
    assert_eq!(card["energy"], json!({"state":"1.5","unit":"kWh"}));
    let url = format!("{}/api/home-assistant/power/{}/switch", w.base, w.printer);
    let command = |state| {
        w.admin
            .post(&url)
            .json(&json!({"revision":card["revision"], "state":state}))
            .send()
    };
    assert_eq!(
        command("toggle").await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    assert!(w.sent().is_empty());
    assert_eq!(
        command("off").await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::Off)]);
    assert_eq!(w.detach(&link).await, StatusCode::NO_CONTENT);
    startup::stop(&mut w.server).await;
}
