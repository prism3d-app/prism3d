use super::*;
use filament_service::place_climate::Sensors;
use prism3d_contracts::host::source_bindings_v1::{
    BindingPresence, SourceBindings, bind_source_bindings,
};

#[tokio::test]
async fn a_partial_drain_rolls_back_the_request_and_leaves_recovery_to_the_worker() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.submit(&[
        (-130, Some(70.), 10.),
        (-120, Some(62.), 10.),
        (-100, Some(1.), 10.125),
        (-80, Some(0.), 10.125),
        (-60, Some(0.), 10.125),
        (-40, Some(0.), 10.125),
        (-20, Some(0.), 10.125),
    ])
    .await;
    let refusal = expect(
        workshop_client("admin")
            .delete(&rig.server.url)
            .header("x-fixture-replay", "yes"),
        409,
    )
    .await;
    assert_eq!(refusal["code"], "dryer_recovery_in_progress");
    assert_eq!(rig.checkpoint().await, (0, false));
    assert_eq!(rig.sessions().await, json!([]));
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(7, false).await;
    let sessions = rig.sessions().await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
    assert_eq!(sessions[0]["ended_at"], json!(rig.at(-100)));
}

#[tokio::test]
async fn unlinking_alone_cannot_move_an_enabled_legacy_detector_onto_an_ordered_stream() {
    let dryer = super::super::Dryer::new(support::service().await).await;
    dryer.enable().await;
    let inventory = &dryer.service.pool;
    let folder = tempfile::tempdir().unwrap();
    let history = History {
        installation: id(10),
        timeline: id(11),
    };
    let observations = Observations::sqlite(&folder.path().join("obs"), history)
        .await
        .unwrap();
    let register = || {
        let (issuer, access) = bind_dryer_reader(id(12));
        Sources::ordered(
            inventory,
            issuer,
            Arc::new(observations.dryer_reader(access)),
            now,
        )
    };
    assert!(matches!(
        register().await,
        Err(filament_service::StartError::Refused(_))
    ));
    let revision: Uuid = owner_sql!(
        inventory,
        sqlx::query_scalar("select revision from place_climate_bindings"),
        fetch_one
    )
    .unwrap();
    let path = format!(
        "/api/filament/place-climate/{}?revision={revision}",
        dryer.code
    );
    let (status, _) = dryer
        .service
        .send(reqwest::Method::DELETE, &path, None)
        .await;
    assert_eq!(status, 204);
    assert!(matches!(
        register().await,
        Err(filament_service::StartError::Refused(_))
    ));
    let (status, _) = dryer
        .service
        .send(reqwest::Method::DELETE, &dryer.path, None)
        .await;
    assert_eq!(status, 204);
    let _ready = register().await.unwrap();
}

#[tokio::test]
async fn a_legacy_monitor_cannot_claim_a_place_with_a_capability_assignment() {
    let dryer = super::super::Dryer::new(support::service().await).await;
    let service = &dryer.service;
    let place: Uuid = owner_sql!(
        &service.pool,
        sqlx::query_scalar("select id from places where code = $1").bind(&dryer.code),
        fetch_one
    )
    .unwrap();
    let peer = Peer::direct(Point {
        at: now(),
        watts: Some(0.),
        kwh: 1.,
    });
    let (caller, audience) = bind_caller_audience();
    let admin = caller.issue(true);
    let owner = Arc::new(PlaceChannels::new(service.pool.clone(), Mode::Bundled));
    let (grant, devices) = bind_devices(
        ResourceOwner::Filament,
        Arc::new(Access(audience)),
        peer.provider.clone(),
        owner.clone(),
    );
    let selection = devices
        .discover(&grant, &admin)
        .await
        .unwrap()
        .unwrap()
        .targets()
        .find(|target| target.endpoint.channel.capability == Capability::Power)
        .unwrap();
    let edit = BindingEdit {
        resource: Resource::Place(place.into()),
        capability: Capability::Power,
        expected: None,
        selection: Some(selection),
    };
    owner.edit(&devices, &grant, &admin, edit).await.unwrap();
    let source: Value = sqlx::query_scalar(
        "select jsonb_build_object('source', url, 'source_id', source_id) from home_assistant_connection",
    ).fetch_one(&service.host_pool).await.unwrap();
    let path = format!("/api/filament/place-climate/{}", dryer.code);
    let (status, _) = service
        .send(
            reqwest::Method::PUT,
            &path,
            Some(crate::sensors::binding(&source)),
        )
        .await;
    assert_eq!(status, 409);
    let (status, _) = service
        .send(reqwest::Method::PUT, &dryer.path, Some(config()))
        .await;
    assert_eq!(status, 409);
    let claimed: bool = owner_sql!(
        &service.pool,
        sqlx::query_scalar("select exists(select 1 from place_climate_bindings)"),
        fetch_one
    )
    .unwrap();
    assert!(!claimed);
}

#[tokio::test]
async fn a_restart_resumes_active_power_and_coverage_loss_never_finishes_it() {
    for error in [DryerReplayError::Gap, DryerReplayError::Expired] {
        let mut rig = Rig::new(false).await;
        rig.enable().await;
        rig.submit(&[(-45, Some(50.), 10.), (-35, Some(41.), 10.)])
            .await;
        *rig.server.fault.lock().unwrap() = None;
        rig.wait(2, false).await;
        let first = rig.sessions().await;
        assert_eq!(first[0]["status"], "active");
        *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Unavailable);
        rig.db.reopen().await;
        rig.server = Server::start(&rig.db, &rig.observations).await;
        assert_eq!(rig.sessions().await[0]["id"], first[0]["id"]);
        *rig.server.fault.lock().unwrap() = Some(error);
        rig.wait(2, true).await;
        let interrupted = rig.sessions().await;
        assert_eq!(interrupted[0]["id"], first[0]["id"]);
        assert_eq!(interrupted[0]["reason"], "interrupted");
        assert_eq!(interrupted[0]["ended_at"], Value::Null);
        let result = expect(workshop_client("guest").get(&rig.server.url), 200).await;
        assert_eq!(result["input_review"], true);
        expect(
            workshop_client("admin")
                .put(&rig.server.url)
                .json(&config()),
            204,
        )
        .await;
        let result = expect(workshop_client("guest").get(&rig.server.url), 200).await;
        assert!(result.get("input_review").is_none());
        assert_eq!(result["sessions"], interrupted);
    }
}

#[tokio::test]
async fn a_late_commit_stops_before_the_ambiguous_page_instead_of_sorting_by_time() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.submit(&[(-60, Some(55.), 2.), (-50, Some(50.), 2.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Unavailable);
    rig.submit(&[(-40, Some(0.), 2.), (-55, None, 2.), (-20, Some(0.), 2.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, true).await;
    let sessions = rig.sessions().await;
    assert_eq!(sessions[0]["reason"], "interrupted");
    assert_eq!(sessions[0]["last_reading"], json!(rig.at(-50)));
    assert_eq!(sessions[0]["ended_at"], Value::Null);
}

#[tokio::test]
async fn only_an_admin_can_edit_visible_roles_and_stale_revisions_cannot_read() {
    let rig = Rig::new(false).await;
    let guest = rig.caller.issue(false);
    let power = BindingEdit {
        resource: Resource::Place(id(4)),
        capability: Capability::Power,
        expected: None,
        selection: Some(rig.target(Capability::Power)),
    };
    assert_eq!(
        rig.owner
            .edit(&rig.devices, &rig.grant, &guest, power)
            .await,
        Err(DeviceError::Identity(IdentityError::Forbidden))
    );
    let shelf = BindingEdit {
        resource: Resource::Place(id(5)),
        ..power
    };
    assert_eq!(
        rig.owner
            .edit(&rig.devices, &rig.grant, &rig.caller.issue(true), shelf)
            .await,
        Err(DeviceError::Forbidden)
    );
    let assignment = rig.bind(Capability::Power).await;
    backdate(&rig).await;
    let (grant, access) = bind_source_bindings();
    let sensors = Sensors::new(rig.db.pool.clone(), access);
    assert_eq!(
        sensors.binding_presence(&grant, id(1)).await,
        Ok(BindingPresence::Bound)
    );
    assert_eq!(
        rig.devices
            .current(&rig.grant, &guest, assignment.key())
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        rig.edit(Capability::Power, None, true).await,
        Err(DeviceError::BindingChanged)
    );
    let change = rig
        .edit(Capability::Power, Some(assignment.revision), true)
        .await
        .unwrap();
    let replacement = change.opened.unwrap();
    assert_ne!(replacement.revision, assignment.revision);
    assert_eq!(change.closed.unwrap().until, Some(replacement.from));
    assert_eq!(
        rig.devices
            .current(&rig.grant, &guest, assignment.key())
            .await,
        Err(DeviceError::BindingChanged)
    );
    backdate(&rig).await;
    let removed = rig
        .edit(Capability::Power, Some(replacement.revision), false)
        .await
        .unwrap();
    assert_eq!(removed.opened, None);
    assert_eq!(
        sensors.binding_presence(&grant, id(1)).await,
        Ok(BindingPresence::Clear)
    );
}

// Keep consecutive fixture edits distinct even with SQLite's millisecond clock.
async fn backdate(rig: &Rig) {
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query("update place_channels set assigned_at=$1 where retired_at is null")
            .bind(time(rig.at(-10))),
        execute
    )
    .unwrap();
}

#[tokio::test]
async fn replacing_only_energy_fences_the_old_pair_and_preserves_the_power_assignment() {
    let rig = Rig::new(false).await;
    let power = rig.bind(Capability::Power).await;
    let energy = rig.bind(Capability::Energy).await;
    rig.configure().await;
    let before = rig.bindings.current(&rig.source).await.unwrap();
    assert_eq!(
        rig.edit(Capability::Energy, Some(energy.revision), true)
            .await,
        Err(DeviceError::BindingChanged)
    );
    expect(workshop_client("member").delete(&rig.server.url), 403).await;
    *rig.server.fault.lock().unwrap() = None;
    expect(workshop_client("admin").delete(&rig.server.url), 204).await;
    let disabled = rig.bindings.current(&rig.source).await.unwrap();
    assert!(disabled.dryers().is_empty());
    let change = rig
        .edit(Capability::Energy, Some(energy.revision), true)
        .await
        .unwrap();
    expect(
        workshop_client("admin")
            .put(&rig.server.url)
            .json(&config()),
        204,
    )
    .await;
    let held = rig
        .bindings
        .hold_unchanged(&rig.source, &before)
        .await
        .unwrap();
    assert!(held.unchanged().dryers().is_empty());
    assert_eq!(held.unchanged().channels().len(), 1);
    assert_eq!(held.unchanged().channels()[0].revision, power.revision);
    drop(held);
    let after = rig.bindings.current(&rig.source).await.unwrap();
    let binding = after.dryers()[0].binding();
    assert_eq!(binding.power().revision, power.revision);
    assert_eq!(
        binding.energy().unwrap().revision,
        change.opened.unwrap().revision
    );
}

#[tokio::test]
async fn failed_spool_history_rolls_back_the_cursor_and_the_whole_page_then_recovers_once() {
    use filament_service::Database;
    let rig = Rig::new(false).await;
    rig.enable().await;
    visits(&rig).await;
    rig.submit(&[
        (-380, Some(50.), 2.),
        (-370, Some(50.), 2.),
        (-320, Some(0.), 2.25),
        (-300, Some(0.), 2.25),
    ])
    .await;
    let pool = &rig.db.pool;
    let (reject, restore) = match pool {
        Database::Postgres(pg) => {
            sqlx::query(
                "create function refuse_visit() returns trigger language plpgsql as
                $$ begin raise exception 'fixture'; end $$",
            )
            .execute(pg)
            .await
            .unwrap();
            (
                "create trigger refuse_visit before insert on drying_entry_spools
                for each row execute function refuse_visit()",
                "drop trigger refuse_visit on drying_entry_spools",
            )
        }
        Database::Sqlite(_) => (
            "create trigger refuse_visit before insert on drying_entry_spools
            begin select raise(abort, 'fixture'); end",
            "drop trigger refuse_visit",
        ),
    };
    owner_sql!(pool, sqlx::query(reject), execute).unwrap();
    *rig.server.fault.lock().unwrap() = None;
    // The admin command must drain the very same prefix as the worker.
    expect(workshop_client("admin").delete(&rig.server.url), 500).await;
    assert_eq!(rig.checkpoint().await, (0, false));
    assert_eq!(rig.sessions().await, json!([]));
    owner_sql!(pool, sqlx::query(restore), execute).unwrap();
    rig.wait(4, false).await;
    let recorded = rig.sessions().await;
    assert_eq!(recorded.as_array().unwrap().len(), 1);
    assert_eq!(recorded[0]["spools"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn a_restart_completes_the_original_session_without_reapplying_the_first_page() {
    let mut rig = Rig::new(false).await;
    let meter = rig.enable().await;
    rig.submit(&[(-65, Some(51.), 10.), (-55, Some(42.), 10.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let first = rig.sessions().await;
    *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Unavailable);
    rig.submit(&[(-35, Some(1.), 10.25), (-15, Some(0.), 10.5)])
        .await;
    rig.db.reopen().await;
    rig.server = Server::start(&rig.db, &rig.observations).await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(4, false).await;
    let after = rig.sessions().await;
    assert_eq!(after.as_array().unwrap().len(), 1);
    assert_eq!(after[0]["id"], first[0]["id"]);
    assert_eq!(after[0]["ended_at"], json!(rig.at(-35)));
    assert_eq!(after[0]["energy_kwh"], 0.25);
    let revision: Uuid = owner_sql!(
        &rig.db.pool,
        sqlx::query_scalar("select meter_revision from dryer_sessions"),
        fetch_one
    )
    .unwrap();
    assert_eq!(revision, Uuid::from(meter.revision));
}

#[tokio::test]
async fn a_foreign_registration_and_an_unavailable_store_never_mean_no_bindings() {
    use prism3d_contracts::filament::sensor_bindings_v1::SensorBindingError;
    let rig = Rig::new(false).await;
    rig.bind(Capability::RelativeHumidity).await;
    let (other, _) = bind_sensor_source(SensorSource {
        id: id(1),
        generation: id(3),
    });
    assert!(matches!(
        rig.bindings.current(&other).await,
        Err(SensorBindingError::Forbidden)
    ));
    let before = rig.bindings.current(&rig.source).await.unwrap();
    rig.db.close().await;
    assert!(matches!(
        rig.bindings.hold_unchanged(&rig.source, &before).await,
        Err(SensorBindingError::Unavailable)
    ));
    assert_eq!(
        rig.edit(Capability::Power, None, true).await,
        Err(DeviceError::Unavailable)
    );
}

#[tokio::test]
async fn power_only_silence_requires_review_and_an_enabled_dryer_cannot_drop_pending_work() {
    let rig = Rig::new(false).await;
    expect(
        workshop_client("admin")
            .put(&rig.server.url)
            .json(&config()),
        409,
    )
    .await;
    rig.bind(Capability::Power).await;
    rig.configure().await;
    rig.submit(&[(-165, Some(68.), 20.), (-155, Some(41.), 20.5)])
        .await;
    let place = rig.server.url.replace("automatic-drying", "places");
    expect(workshop_client("member").delete(place), 409).await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let sessions = rig.sessions().await;
    assert_eq!(sessions[0]["reason"], "interrupted");
    assert_eq!(sessions[0]["ended_at"], Value::Null);
    assert_eq!(sessions[0]["energy_kwh"], Value::Null);
    assert_eq!(sessions[0]["peak_watts"], 68.);
}

#[tokio::test]
async fn a_detected_run_and_assisted_plan_finish_as_one_session_on_the_same_meter() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    visits(&rig).await;
    rig.submit(&[(-65, Some(50.), 10.), (-55, Some(55.), 10.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let detected = rig.sessions().await;
    let plan = json!({
        "spools":["A2222"], "detected_id":detected[0]["id"],
        "target_temperature_celsius":55, "target_hours":3
    });
    let path = rig
        .server
        .url
        .replace("automatic-drying", "assisted-drying");
    expect(workshop_client("guest").post(&path).json(&plan), 403).await;
    let attached = expect(workshop_client("member").post(&path).json(&plan), 201).await;
    assert_eq!(attached["id"], detected[0]["id"]);
    rig.submit(&[(-35, Some(0.), 10.125), (-15, Some(0.), 10.25)])
        .await;
    rig.wait(4, false).await;
    let sessions = rig.sessions().await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
    assert_eq!(sessions[0]["id"], detected[0]["id"]);
    assert_eq!(sessions[0]["target_seconds"], 10800);
    assert_eq!(sessions[0]["target_temperature_celsius"], 55);
    assert_eq!(sessions[0]["peak_temperature_celsius"], Value::Null);
    assert_eq!(sessions[0]["ended_at"], json!(rig.at(-35)));
    assert_eq!(sessions[0]["energy_kwh"], 0.125);
}

#[tokio::test]
async fn a_revoked_reader_cannot_trap_an_admin_or_invent_a_finish_when_disabled() {
    let rig = Rig::new(false).await;
    let meter = rig.enable().await;
    rig.submit(&[(-42, Some(52.), 3.), (-32, Some(60.), 3.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Forbidden);
    expect(workshop_client("admin").delete(&rig.server.url), 204).await;
    let dryer = expect(workshop_client("guest").get(&rig.server.url), 200).await;
    assert_eq!(dryer["config"], Value::Null);
    assert_eq!(dryer["sessions"][0]["reason"], "interrupted");
    assert_eq!(dryer["sessions"][0]["ended_at"], Value::Null);
    let removed = rig
        .edit(Capability::Power, Some(meter.revision), false)
        .await
        .unwrap();
    assert_eq!(removed.closed.unwrap().revision, meter.revision);
}

#[tokio::test]
async fn a_member_can_finish_a_timer_during_replay_failure_without_replaying_its_tail() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    visits(&rig).await;
    rig.submit(&[(-65, Some(53.), 10.), (-55, Some(49.), 10.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let start = rig
        .server
        .url
        .replace("automatic-drying", "assisted-drying");
    let member = workshop_client("member");
    let activity = rig.sessions().await;
    let plan = json!({"spools":["A2222"],"target_temperature_celsius":55,"target_hours":3,
        "detected_id":activity[0]["id"]});
    let timer = expect(member.post(&start).json(&plan), 201).await;
    let finish = format!("{start}/{}/finish", timer["id"].as_str().unwrap());
    let active = rig.sessions().await;
    *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Unavailable);
    rig.submit(&[(-37, Some(0.), 11.), (-17, Some(0.), 11.)])
        .await;
    let stale = expect(
        member.post(&finish).json(&json!({"revision":Uuid::nil()})),
        409,
    )
    .await;
    assert_eq!(stale["code"], "dryer_session_changed");
    assert_eq!(rig.checkpoint().await, (2, false));
    let end = json!({"revision":active[0]["revision"],"finished_at":rig.at(-24)});
    expect(member.post(&finish).json(&end), 204).await;
    *rig.server.fault.lock().unwrap() = None;
    assert_eq!(rig.checkpoint().await, (2, true));
    let completed = rig.sessions().await;
    assert_eq!(completed.as_array().unwrap().len(), 1);
    assert_eq!(completed[0]["ended_at"], json!(rig.at(-24)));
    assert_eq!(completed[0]["detected_end"], Value::Null);
    assert_eq!(completed[0]["power_interrupted"], true);
}
