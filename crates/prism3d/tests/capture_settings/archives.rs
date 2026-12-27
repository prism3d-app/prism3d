use std::sync::Arc;

use axum::http::HeaderMap;
use printer_service::database::Engine;
use prism3d_contracts::{
    host::identity_v1::Caller,
    storage::objects_v1::{LocationId, bind_owner},
};
use prism3d_storage::registry::{LocalRegistry, PlacementPolicy, PolicyAssignment};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};

use super::*;
use common::archives::{Placement, SUBJECT, reference};

struct Fixture {
    workshop: Workshop,
    files: tempfile::TempDir,
    _postgres: Option<test_support::Postgres>,
    placement: Placement,
    location: LocationId,
    assignment: PolicyAssignment,
    caller: Caller,
    api: Api,
    recorder: Arc<Mutex<Recorder>>,
}

impl Fixture {
    async fn new() -> Self {
        let mut workshop = Workshop::new().await;
        let files = tempfile::tempdir().unwrap();
        let path = files.path().canonicalize().unwrap();
        tokio::fs::create_dir(path.join("objects")).await.unwrap();
        let roots = [("private-root".to_owned(), path.join("objects"))].into();
        let (registry, postgres) = match workshop.db.pool.engine() {
            Engine::Sqlite => {
                let pool = SqlitePool::connect_with(
                    SqliteConnectOptions::new()
                        .filename(path.join("registry"))
                        .create_if_missing(true),
                )
                .await
                .unwrap();
                (LocalRegistry::sqlite(pool, roots).await.unwrap(), None)
            }
            Engine::Postgres => {
                let db = test_support::postgres().await;
                (
                    LocalRegistry::postgres(db.pool.clone(), roots)
                        .await
                        .unwrap(),
                    Some(db),
                )
            }
        };
        let location = registry
            .register("private-root", "Private location")
            .await
            .unwrap()
            .id;
        let placement = Placement::new(Arc::new(registry));
        workshop.reopen_with(placement.catalog()).await;
        workshop.owner.activate(id(3), None, id(4)).await.unwrap();
        let (api, recorder) = workshop.archive_recorder().await;
        bind_meter(&recorder, 10).await;
        let mut headers = HeaderMap::new();
        headers.insert("cookie", api.cookie.parse().unwrap());
        let identity = workshop.app.state.identity.as_ref();
        let (caller, _) = identity.verified_session(&headers).await.unwrap().unwrap();
        let assignment = placement.approve(identity, &caller, location).await;
        Self {
            workshop,
            files,
            _postgres: postgres,
            placement,
            location,
            assignment,
            caller,
            api,
            recorder,
        }
    }

    async fn edit(&self) -> Value {
        let view = self.api.read().await;
        let channel = json!({"source":id::<Uuid>(3), "generation":id::<Uuid>(4), "device":id::<Uuid>(5),
            "capability":"power","channel":id::<Uuid>(6),"revision":id::<Uuid>(10)});
        let target = json!({"place":id::<Uuid>(9)});
        let policy = reference(self.assignment);
        assert_eq!(
            view["archive_options"],
            json!({
                "max_records":524288, "max_channels":64, "max_retention_days":65535,
                "policies":[{"policy":policy,"name":"Approved"}],
                "channels":[{"target":target,"channel":channel}]
            })
        );
        let mut edit = layered(&view["edit"]["revision"]);
        edit["archives"] = json!([{
            "profile":id::<Uuid>(12), "target": target, "channels":[channel],
            "outcomes":["succeeded","interrupted"], "max_records":30, "retention_days":14, "policy":policy
        }]);
        edit
    }
}

async fn refused(api: &Api, edit: &Value, status: StatusCode, code: &str) {
    for reply in [api.preview(edit).await, api.put(edit).await] {
        assert_eq!(reply.status(), status);
        assert_eq!(reply.json::<Value>().await.unwrap(), json!({"code":code}));
    }
}

async fn unavailable(api: &Api, edit: &Value) {
    refused(
        api,
        edit,
        StatusCode::CONFLICT,
        "archive_policy_unavailable",
    )
    .await;
}

async fn product(f: &Fixture, offer: Offer) -> Api {
    let routes = prism3d_host::capture::local_archive_routes(
        f.workshop.app.state.identity.clone(),
        prism3d_observations::capture::archive_administration(f.recorder.clone()),
        offer,
    );
    f.workshop.serve(routes).await
}

// Power is eligible only for drying. Register a temperature channel on the
// same assigned device so both rules are valid for Workshop at once.
async fn machine_rule(f: &Fixture, place: &Value) -> Value {
    let scope = BindingScope {
        resource: Resource::Machine(id(7)),
        revision: id(8),
        series: Series {
            source: id(3),
            generation: id(4),
            device: id(5),
            capability: Capability::Temperature,
            channel: id(16),
        },
        from: DateTime::UNIX_EPOCH,
        until: None,
    };
    let consumer = Consumer {
        scope,
        requirements: vec![],
    };
    f.recorder
        .lock()
        .await
        .register(
            scope.series,
            vec![consumer],
            Phase::Idle,
            DateTime::UNIX_EPOCH,
        )
        .await
        .unwrap();
    let mut rule = place.clone();
    rule["target"] = json!({"machine":id::<Uuid>(7)});
    rule["channels"][0]["capability"] = json!("temperature");
    rule["channels"][0]["channel"] = json!(id::<Uuid>(16));
    rule["channels"][0]["revision"] = json!(id::<Uuid>(8));
    rule
}

#[tokio::test]
async fn each_product_can_replace_only_its_own_archive_selection() {
    let mut f = Fixture::new().await;
    let mut edit = f.edit().await;
    let place = edit["archives"][0].clone();
    let machine = machine_rule(&f, &place).await;
    let view = f.api.read().await;
    let options = view["archive_options"]["channels"].as_array().unwrap();
    let option = |rule: &Value| json!({"target":rule["target"],"channel":rule["channels"][0]});
    assert_eq!(options.len(), 2);
    assert!(options.contains(&option(&machine)));
    assert!(options.contains(&option(&place)));
    edit["revision"] = view["edit"]["revision"].clone();
    edit["archives"] = json!([machine, place]);
    f.api.apply(&edit).await;

    let printers = product(&f, Offer::Printers).await;
    let filament = product(&f, Offer::Filament).await;
    let stale = printers.read().await["edit"].clone();
    let mut unassign = stale.clone();
    unassign["assignments"] = json!([]);
    refused(
        &printers,
        &unassign,
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_capture_settings",
    )
    .await;
    for (api, visible, hidden) in [(&printers, &machine, &place), (&filament, &place, &machine)] {
        let view = api.read().await;
        assert_eq!(
            view["archive_options"]["channels"],
            json!([option(visible)])
        );
        let mut draft = view["edit"].clone();
        assert_eq!(draft["archives"], json!([visible]));
        let mut bad = draft.clone();
        bad["archives"] = json!([hidden]);
        bad["archives"][0]["max_records"] = json!(31);
        refused(
            api,
            &bad,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_capture_settings",
        )
        .await;
        assert_eq!(api.read().await["edit"], draft);
        draft["archives"][0]["retention_days"] = json!(21);
        let preview = ok(api.preview(&draft).await).await;
        assert_eq!(
            preview["archives"],
            json!({"before":[visible],"after":draft["archives"],
                   "assigned_before":[visible["target"]],"assigned_after":[visible["target"]]})
        );
        let saved = api.apply(&draft).await;
        assert_eq!(api.read().await["edit"], saved);
    }

    let mut clear = printers.read().await["edit"].clone();
    conflict(printers.preview(&stale).await).await;
    conflict(printers.put(&stale).await).await;
    let mut expected = machine;
    expected["retention_days"] = json!(21);
    assert_eq!(clear["archives"], json!([expected]));
    clear["archives"] = json!([]);
    printers.apply(&clear).await;
    assert!(printers.read().await["edit"].get("archives").is_none());
    let mut expected = place;
    expected["retention_days"] = json!(21);
    f.workshop.reopen_with(f.placement.catalog()).await;
    let (workshop, _) = f.workshop.archive_recorder().await;
    assert_eq!(workshop.read().await["edit"]["archives"], json!([expected]));
}

#[tokio::test]
async fn a_saved_http_edit_selects_only_archive_receipts_on_the_active_recorder() {
    use prism3d_contracts::observations::measurements_v1::{HistoryReader, Observation};
    use prism3d_observations::{
        archive::{Attempt, Outcome, Session},
        capture::{ArchiveStart, Receipt},
    };
    let f = Fixture::new().await;
    let (scope, grant) = bind_meter(&f.recorder, 10).await;
    let mut edit = f.edit().await;
    edit["workshop"] = json!([]);
    edit["profiles"][0]["schedule"] =
        json!([{"phase":"idle","purpose":"archive","sampling":"full"}]);
    f.api.apply(&edit).await;
    let mut recorder = f.recorder.lock().await;
    let start = DateTime::<Utc>::from_timestamp(4_102_444_800, 0).unwrap();
    let attempt = Attempt::Drying {
        session: id(19),
        place: id(9),
    };
    let request = ArchiveStart {
        archive: id(20),
        attempt,
        start,
        scopes: &[scope],
        pre_event: None,
    };
    let token = recorder
        .provision_configured(request)
        .await
        .unwrap()
        .unwrap();
    let observation = Observation {
        id: id(21),
        series: scope.series,
        observed_at: start,
        reading: Reading::Available {
            value: Finite::new(31.0).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    };
    assert_eq!(
        recorder.submit(&grant, observation).await,
        Ok(Receipt::Committed)
    );
    let end = start + TimeDelta::seconds(1);
    let sealed = recorder
        .seal(
            &token,
            Some(Session::drying(id(19), id(9))),
            Outcome::Succeeded,
            end,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sealed.plan().location, f.location);
    assert_eq!(sealed.plan().expires_at, Some(end + TimeDelta::days(14)));
    assert_eq!(sealed.plan().frames.len(), 1);
    assert_eq!(sealed.plan().frames[0].key.binding, scope.into());
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let graph = f.workshop.owner.reader(access);
    let reader = issuer.issue(scope, ReadPurpose::History).unwrap();
    assert_eq!(graph.latest(&reader).await.unwrap().observation, None);
}

#[tokio::test]
async fn an_unverified_catalog_cannot_masquerade_as_an_empty_one_or_erase_the_saved_selection() {
    let mut f = Fixture::new().await;
    let edit = f.edit().await;
    f.api.apply(&edit).await;
    let reminted = Arc::new(bind_owner(id(302)).0);
    let miswired = f.placement.objects.policy_catalog(reminted, vec![SUBJECT]);
    f.workshop.reopen_with(miswired).await;
    let (bad, _) = f.workshop.archive_recorder().await;
    let response = bad.get().await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"code":"capture_unavailable"})
    );
    f.workshop.reopen_with(f.placement.catalog()).await;
    let (restored, _) = f.workshop.archive_recorder().await;
    assert_eq!(restored.read().await["edit"]["archives"], edit["archives"]);
}

#[tokio::test]
async fn a_profile_editor_can_round_trip_the_complete_edit_without_replacing_archive_choices() {
    let f = Fixture::new().await;
    let mut edit = f.edit().await;
    edit["retention"] = json!([{
        "target":{"profile":id::<Uuid>(12)},
        "graph":{"tiers":[],"retain_seconds":60},
        "pre_event":{"seconds":12,"max_records":1}
    }]);
    let saved = f.api.apply(&edit).await;
    let mut draft = f.api.read().await["edit"].clone();
    assert_eq!(draft, saved);
    draft["profiles"][0]["schedule"][0]["sampling"] = json!("full");
    let preview = ok(f.api.preview(&draft).await).await;
    assert!(preview.get("archives").is_none());
    assert_eq!(preview["impacts"][0]["changes"][0]["purpose"], "detector");
    assert_eq!(f.api.read().await["edit"], saved);
    let result = f.api.apply(&draft).await;
    assert_eq!(f.api.read().await["edit"], result);
    assert_eq!(result["archives"], saved["archives"]);
    assert_eq!(result["series"], saved["series"]);
    assert_eq!(result["retention"], saved["retention"]);
    let mut draft = result;
    draft["assignments"] = json!([]);
    let preview = ok(f.api.preview(&draft).await).await;
    assert_eq!(preview["archives"]["assigned_after"], json!([]));
    assert_eq!(
        preview["impacts"][0]["retention"]["after"]["graph"]["origin"],
        "release"
    );
    let unassigned = f.api.apply(&draft).await;
    assert_eq!(f.api.read().await["edit"], unassigned);
    assert_eq!(unassigned["archives"], saved["archives"]);
    assert_eq!(unassigned["retention"], saved["retention"]);
}

#[tokio::test]
async fn a_schedule_only_editor_cannot_erase_archive_choices_even_across_restart() {
    let mut f = Fixture::new().await;
    let edit = f.edit().await;
    let preview = ok(f.api.preview(&edit).await).await;
    assert_eq!(
        preview["archives"],
        json!({"before":[],"after":edit["archives"],"assigned_before":[],"assigned_after":[edit["archives"][0]["target"]]})
    );
    assert_eq!(f.api.read().await["edit"]["archives"], Value::Null);
    let saved = f.api.apply(&edit).await;
    assert_eq!(f.api.read().await["edit"], saved);
    let mut unassigned = saved.clone();
    unassigned["assignments"] = json!([]);
    let changes = ok(f.api.preview(&unassigned).await).await;
    assert_eq!(
        changes["archives"]["assigned_before"],
        json!([edit["archives"][0]["target"]])
    );
    assert_eq!(changes["archives"]["assigned_after"], json!([]));
    let mut old = saved.clone();
    old.as_object_mut().unwrap().remove("archives");
    old["profiles"][0]["name"] = json!("Renamed");
    old["profiles"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id": id::<Uuid>(14), "name":"New", "schedule":[]}));
    assert_eq!(ok(f.api.preview(&old).await).await["archives"], Value::Null);
    let updated = f.api.apply(&old).await;
    conflict(f.api.put(&saved).await).await;
    let after = f.api.read().await;
    assert_eq!(after["edit"]["archives"], edit["archives"]);
    assert_eq!(after["edit"]["revision"], updated["revision"]);
    f.workshop.reopen_with(f.placement.catalog()).await;
    let (api, _) = f.workshop.archive_recorder().await;
    let mut reloaded = api.read().await["edit"].clone();
    assert_eq!(reloaded["archives"], edit["archives"]);
    assert_eq!(reloaded["devices"], edit["devices"]);
    assert_eq!(reloaded["series"], edit["series"]);
    assert!(
        reloaded["profiles"]
            .as_array()
            .unwrap()
            .contains(&old["profiles"][0])
    );
    let mut orphan = reloaded.clone();
    orphan.as_object_mut().unwrap().remove("archives");
    orphan["profiles"] = json!([]);
    orphan["assignments"] = json!([]);
    refused(
        &api,
        &orphan,
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_capture_settings",
    )
    .await;
    reloaded["archives"] = json!([]);
    api.apply(&reloaded).await;
    assert!(api.read().await["edit"].get("archives").is_none());
}

#[tokio::test]
async fn invalid_selections_and_changed_meter_identity_leave_the_original_policy_intact() {
    let f = Fixture::new().await;
    let edit = f.edit().await;
    let before = f.api.read().await;
    let invalid = async |bad: &Value| {
        refused(
            &f.api,
            bad,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_capture_settings",
        )
        .await;
    };
    let rule = &edit["archives"][0];
    let channel = &rule["channels"][0];
    for (field, value) in [
        ("max_records", json!(0)),
        ("max_records", json!(524289)),
        ("retention_days", json!(0)),
        ("retention_days", json!(65536)),
        ("outcomes", json!(["failed"])),
        ("outcomes", json!([])),
        ("outcomes", json!(["succeeded", "succeeded"])),
        ("channels", json!([])),
        ("channels", json!([channel, channel])),
        ("profile", json!(id::<Uuid>(555))),
        ("location", json!(id::<Uuid>(7))),
        ("target", json!({"machine":id::<Uuid>(7)})),
    ] {
        let mut bad = edit.clone();
        bad["archives"][0][field] = value;
        invalid(&bad).await;
    }
    let mut bad = edit.clone();
    bad["archives"] = json!([rule, rule]);
    invalid(&bad).await;
    bad["archives"] = Value::Null;
    invalid(&bad).await;
    let mut bad = edit.clone();
    bad["archives"][0]["channels"][0]["generation"] = json!(id::<Uuid>(42));
    invalid(&bad).await;
    assert_eq!(f.api.read().await, before);
    ok(f.api.preview(&edit).await).await;
    bind_meter(&f.recorder, 13).await;
    conflict(f.api.put(&edit).await).await;
    let mut changed = edit;
    changed["revision"] = f.api.read().await["edit"]["revision"].clone();
    invalid(&changed).await;
    changed["archives"][0]["channels"][0]["revision"] = json!(id::<Uuid>(13));
    changed["archives"][0]["retention_days"] = Value::Null;
    let saved = f.api.apply(&changed).await;
    assert_eq!(f.api.read().await["edit"], saved);
}

#[tokio::test]
async fn foreign_withdrawn_and_revised_policies_require_fresh_owner_approval() {
    let f = Fixture::new().await;
    let mut edit = f.edit().await;
    let before = f.api.read().await["edit"].clone();
    let (grant, access) = bind_owner(id(900));
    let foreign = f
        .placement
        .registry
        .objects(access)
        .assign_policy(&grant, SUBJECT, None, f.assignment.policy)
        .await
        .unwrap();
    let mut forged = edit.clone();
    forged["archives"][0]["policy"] = json!(reference(foreign));
    unavailable(&f.api, &forged).await;
    ok(f.api.preview(&edit).await).await;
    let placement = &f.placement;
    placement
        .objects
        .unassign_policy(&placement.grant, f.assignment)
        .await
        .unwrap();
    unavailable(&f.api, &edit).await;
    assert_eq!(f.api.read().await["archive_options"]["policies"], json!([]));
    let current = placement
        .objects
        .assign_policy(&placement.grant, SUBJECT, None, f.assignment.policy)
        .await
        .unwrap();
    unavailable(&f.api, &edit).await;
    edit["archives"][0]["policy"] = json!(reference(current));
    ok(f.api.preview(&edit).await).await;
    let admin = placement
        .registry
        .admin(f.workshop.app.state.identity.as_ref());
    let revised = admin
        .save_policy(
            &f.caller,
            Some(current.policy),
            "Revised",
            PlacementPolicy {
                initial: f.location,
                transition: None,
            },
        )
        .await
        .unwrap();
    unavailable(&f.api, &edit).await;
    let read = f.api.read().await;
    assert_eq!(read["edit"], before);
    assert_eq!(read["archive_options"]["policies"], json!([]));
    let approved = placement
        .objects
        .assign_policy(&placement.grant, SUBJECT, Some(current), revised.version)
        .await
        .unwrap();
    edit["archives"][0]["policy"] = json!(reference(approved));
    let saved = f.api.apply(&edit).await;
    assert_eq!(f.api.read().await["edit"], saved);
}

#[tokio::test]
async fn the_legacy_port_cannot_overwrite_a_selection_or_leak_it_to_a_demoted_admin() {
    let f = Fixture::new().await;
    let edit = f.edit().await;
    let saved = f.api.apply(&edit).await;
    let routes = prism3d_host::capture::local_routes(
        f.workshop.app.state.identity.clone(),
        Some(prism3d_observations::capture::administration(
            f.recorder.clone(),
        )),
        Offer::Workshop,
    );
    let old = f.workshop.serve(routes).await;
    unavailable(&old, &saved).await;
    let mut profile_only = old.read().await["edit"].clone();
    assert!(profile_only.get("archives").is_none());
    profile_only["profiles"][0]["name"] = json!("Updated");
    old.apply(&profile_only).await;
    let updated = f.api.read().await["edit"].clone();
    assert_eq!(updated["archives"], saved["archives"]);
    ok(f.api.preview(&updated).await).await;
    sqlx::query("update profiles set workshop_role='member' where workshop_role='admin'")
        .execute(&f.workshop.db.host_pool)
        .await
        .unwrap();
    for response in [
        f.api.get().await,
        f.api.preview(&updated).await,
        f.api.put(&updated).await,
    ] {
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn an_unreachable_destination_has_no_fallback_and_a_repaired_binding_is_usable() {
    let f = Fixture::new().await;
    let edit = f.edit().await;
    ok(f.api.preview(&edit).await).await;
    let path = f.files.path().join("objects");
    let offline = f.files.path().join("offline");
    tokio::fs::rename(&path, &offline).await.unwrap();
    unavailable(&f.api, &edit).await;
    assert_eq!(f.api.read().await["archive_options"]["policies"], json!([]));
    tokio::fs::rename(&offline, &path).await.unwrap();
    let saved = f.api.apply(&edit).await;
    assert_eq!(f.api.read().await["edit"], saved);
}
