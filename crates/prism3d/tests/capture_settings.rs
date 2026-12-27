//! The local Settings API and the live sampler must see the same registrations
//! and replace one complete configuration under one revision.

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "capture_settings/archives.rs"]
mod archives;
mod common;
#[path = "capture_settings/display.rs"]
mod display;
#[path = "capture_settings/fixture.rs"]
mod fixture;
#[path = "capture_settings/retention.rs"]
mod retention;
#[path = "capture_settings/sampling.rs"]
mod sampling;

use std::num::NonZeroU16;

use chrono::{DateTime, TimeDelta, Utc};
use fixture::{Api, Workshop, accepted, conflict, id, ok};
use prism3d_contracts::observations::{
    capture_v1::{Consumer, Phase, Required, Requirement},
    measurements_v1::{
        BindingScope, Capability, Finite, Quality, ReadPurpose, Reading, Resource, ResourceOwner,
        Series, TimeRange, bind_reader,
    },
    printer_v1::{Input, PrinterGraphs, series},
};
use prism3d_observations::{GraphPolicy, capture::Recorder};
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use uuid::Uuid;

fn device() -> Value {
    json!({
        "source": Uuid::from_u128(3),
        "generation": Uuid::from_u128(4),
        "device": Uuid::from_u128(5)
    })
}

fn meter() -> Value {
    json!({"device": device(), "capability": "power", "channel": Uuid::from_u128(6)})
}

fn bindings(place_revision: u128) -> Value {
    json!([
        {"resource": {"machine": Uuid::from_u128(7)}, "revision": Uuid::from_u128(8),
         "from": "1970-01-01T00:00:00Z", "until": null},
        {"resource": {"place": Uuid::from_u128(9)}, "revision": Uuid::from_u128(place_revision),
         "from": "1970-01-01T00:00:00Z", "until": null}
    ])
}

async fn bind_meter(
    recorder: &Mutex<Recorder>,
    place_revision: u128,
) -> (
    BindingScope,
    prism3d_contracts::observations::measurements_v1::ProducerGrant,
) {
    bind_meter_at(recorder, place_revision, DateTime::UNIX_EPOCH).await
}

async fn bind_meter_at(
    recorder: &Mutex<Recorder>,
    place_revision: u128,
    at: DateTime<Utc>,
) -> (
    BindingScope,
    prism3d_contracts::observations::measurements_v1::ProducerGrant,
) {
    let scope = BindingScope {
        resource: Resource::Machine(id(7)),
        revision: id(8),
        series: Series {
            source: id(3),
            generation: id(4),
            device: id(5),
            capability: Capability::Power,
            channel: id(6),
        },
        from: DateTime::UNIX_EPOCH,
        until: None,
    };
    let machine = Consumer {
        scope,
        requirements: vec![],
    };
    let place = Consumer {
        scope: BindingScope {
            resource: Resource::Place(id(9)),
            revision: id(place_revision),
            ..scope
        },
        requirements: vec![Requirement {
            rule: id(11),
            detail: Required::EveryReading,
        }],
    };
    let binding = place.scope;
    let grant = recorder
        .lock()
        .await
        .register(scope.series, vec![machine, place], Phase::Idle, at)
        .await
        .unwrap();
    (binding, grant)
}

async fn registered(w: &Workshop) -> Api {
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (api, recorder) = w.recorder().await;
    bind_meter(&recorder, 10).await;
    api
}

fn layered(revision: &Value) -> Value {
    let profile = Uuid::from_u128(12);
    json!({
        "revision": revision,
        "retention": [],
        "workshop": [{"phase": "idle", "purpose": "history", "sampling": "full"}],
        "profiles": [{"id": profile, "name": "Dryers", "schedule": [
            {"phase": "fault", "purpose": "detector", "sampling": "on_change"}
        ]}],
        "assignments": [{"device": device(), "profile": profile}],
        "devices": [{"device": device(), "schedule": [
            {"phase": "print", "purpose": "pre_event", "sampling": {"interval_seconds": 15}}
        ]}],
        "series": [{"series": meter(), "schedule": [
            {"phase": "fault", "purpose": "archive", "sampling": "off"}
        ]}]
    })
}

#[tokio::test]
async fn a_fresh_workshop_offers_presets_without_installing_one() {
    let w = Workshop::new().await;
    let (api, _) = w.recorder().await;
    let view = api.read().await;
    let revision: Uuid = serde_json::from_value(view["edit"]["revision"].clone()).unwrap();
    assert_eq!(
        view["edit"],
        json!({"revision": revision, "workshop": [], "profiles": [], "assignments": [],
               "devices": [], "series": [], "retention":[]})
    );
    assert_eq!(view["channels"], json!([]));
    let phases = ["idle", "preparation", "print", "pause", "fault", "cooldown"];
    assert_eq!(view["phases"], json!(phases));
    let purposes = ["history", "pre_event", "detector", "archive"];
    assert_eq!(view["purposes"], json!(purposes));
    let presets = view["presets"].as_array().unwrap();
    assert_eq!(presets.len(), 3);
    for (name, destinations, sampling) in [
        ("monitoring_only", purposes.as_slice(), "off"),
        ("diagnostics", &["history"], "full"),
        ("full_archival", &["archive"], "full"),
    ] {
        let preset = presets.iter().find(|p| p["name"] == name).unwrap();
        let schedule = preset["schedule"].as_array().unwrap();
        assert_eq!(schedule.len(), phases.len() * destinations.len());
        for (phase, purpose) in phases
            .into_iter()
            .flat_map(|p| destinations.iter().map(move |d| (p, d)))
        {
            let cell = json!({"phase": phase, "purpose": purpose, "sampling": sampling});
            assert!(schedule.contains(&cell), "{name}: {cell}");
        }
    }
}

#[tokio::test]
async fn an_idle_meter_previews_the_fault_rule_for_its_place_without_applying_it() {
    let w = Workshop::new().await;
    let api = registered(&w).await;
    let before = api.read().await;
    let channel = &before["channels"][0];
    assert_eq!(channel["series"], meter());
    assert_eq!(channel["phase"], "idle");
    assert_eq!(channel["bindings"], bindings(10));
    assert_eq!(
        channel["rules"],
        json!([{
            "rule": Uuid::from_u128(11), "binding": bindings(10)[1], "required": "every_reading",
            "eligibility": "disabled", "interrupted": true
        }])
    );
    let mut edit = before["edit"].clone();
    edit["workshop"] = json!([{"phase": "fault", "purpose": "detector", "sampling": "full"}]);
    assert_eq!(
        ok(api.preview(&edit).await).await,
        json!({
            "revision": edit["revision"],
            "impacts": [{"series": meter(), "bindings": bindings(10), "changes": [{
                "phase": "fault", "purpose": "detector",
                "before": {"sampling": "off", "origin": "workshop"},
                "after": {"sampling": "full", "origin": "workshop"},
                "rules": [{"rule": Uuid::from_u128(11), "binding": bindings(10)[1],
                           "before": "disabled", "after": "sufficient"}]
            }]}],
            "preserved": []
        })
    );
    assert_eq!(api.read().await, before);
}

#[tokio::test]
async fn a_profile_edit_reports_masking_device_and_series_overrides_not_false_changes() {
    let w = Workshop::new().await;
    let api = registered(&w).await;
    let edit = layered(&api.read().await["edit"]["revision"]);
    let mut saved = api.apply(&edit).await;
    let view = api.read().await;
    assert_eq!(view["edit"], saved);
    let effective = view["channels"][0]["effective"].as_array().unwrap();
    assert_eq!(effective.len(), 24);
    for cell in [
        json!({"phase":"idle", "purpose":"history", "sampling":"full", "origin":"workshop"}),
        json!({"phase":"fault", "purpose":"detector", "sampling":"on_change",
               "origin":{"profile": Uuid::from_u128(12)}}),
        json!({"phase":"print", "purpose":"pre_event", "sampling":{"interval_seconds":15},
               "origin":"device"}),
        json!({"phase":"fault", "purpose":"archive", "sampling":"off", "origin":"series"}),
    ] {
        assert!(effective.contains(&cell), "{cell}");
    }
    saved["profiles"][0]["schedule"] = json!([
        {"phase":"print", "purpose":"pre_event", "sampling":"full"},
        {"phase":"fault", "purpose":"detector", "sampling":"on_change"},
        {"phase":"fault", "purpose":"archive", "sampling":"full"}
    ]);
    assert_eq!(
        ok(api.preview(&saved).await).await,
        json!({"revision": saved["revision"], "impacts": [], "preserved": [
            {"series": meter(), "phase":"print", "purpose":"pre_event",
             "sampling":{"interval_seconds":15}, "origin":"device"},
            {"series": meter(), "phase":"fault", "purpose":"archive",
             "sampling":"off", "origin":"series"}
        ]})
    );
}

#[tokio::test]
async fn a_dangling_assignment_cannot_partially_replace_the_live_or_saved_policy() {
    let mut w = Workshop::new().await;
    let api = registered(&w).await;
    let edit = layered(&api.read().await["edit"]["revision"]);
    let mut saved = api.apply(&edit).await;
    let mut invalid = saved.clone();
    invalid["workshop"] = json!([]);
    invalid["profiles"] = json!([]);
    invalid["series"] = json!([]);
    for reply in [api.preview(&invalid).await, api.put(&invalid).await] {
        assert_eq!(reply.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            reply.json::<Value>().await.unwrap()["code"],
            "invalid_capture_settings"
        );
    }
    assert_eq!(api.read().await["edit"], saved);

    let fresh = w.restart().await;
    let reopened = fresh.read().await;
    assert_eq!(reopened["channels"], json!([]));
    assert_ne!(reopened["edit"]["revision"], saved["revision"]);
    conflict(fresh.put(&saved).await).await;
    saved["revision"] = reopened["edit"]["revision"].clone();
    assert_eq!(reopened["edit"], saved);
}

#[tokio::test]
async fn a_local_save_releases_host_instead_of_waiting_for_a_busy_standalone_recorder() {
    let w = Workshop::new().await;
    let (api, recorder) = w.recorder().await;
    let mut edit = api.read().await["edit"].clone();
    edit["workshop"] = json!([{"phase":"print", "purpose":"history", "sampling":"full"}]);
    let busy = recorder.lock().await;
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), api.put(&edit))
        .await
        .expect("a held Host grant must not queue behind the recorder");
    conflict(reply).await;
    drop(busy);
    let saved = api.apply(&edit).await;
    assert_eq!(api.read().await["edit"], saved);
}

#[tokio::test]
async fn concurrent_replacements_commit_exactly_one_complete_edit() {
    let w = Workshop::new().await;
    let api = registered(&w).await;
    let mut left = api.read().await["edit"].clone();
    let right = layered(&left["revision"]);
    left["workshop"] = json!([{"phase":"pause", "purpose":"archive", "sampling":"full"}]);
    let (a, b) = tokio::join!(api.put(&left), api.put(&right));
    let (winner, loser, edit) = if a.status() == StatusCode::OK {
        (a, b, left)
    } else {
        (b, a, right)
    };
    conflict(loser).await;
    let saved = accepted(winner, &edit).await;
    conflict(api.preview(&edit).await).await;
    assert_eq!(api.read().await["edit"], saved);
}

#[tokio::test]
async fn a_stale_recorder_cannot_overwrite_newer_settings_in_storage() {
    let mut w = Workshop::new().await;
    let (first, _) = w.recorder().await;
    let (second, _) = w.recorder().await;
    let mut stale = second.read().await["edit"].clone();
    stale["workshop"] = json!([{"phase":"print", "purpose":"archive", "sampling":"full"}]);
    let mut edit = first.read().await["edit"].clone();
    edit["workshop"] = json!([{"phase":"idle", "purpose":"history", "sampling":"on_change"}]);
    first.apply(&edit).await;
    conflict(second.put(&stale).await).await;
    assert_eq!(second.get().await.status(), StatusCode::SERVICE_UNAVAILABLE);
    let fresh = w.restart().await;
    assert_eq!(fresh.read().await["edit"]["workshop"], edit["workshop"]);
}

#[tokio::test]
async fn a_missing_journal_never_looks_like_an_empty_installation() {
    let w = Workshop::new().await;
    let api = registered(&w).await;
    let before = api.read().await;
    let edit = layered(&before["edit"]["revision"]);
    w.change_journal("alter table capture_policy rename to offline")
        .await;
    for response in [
        api.get().await,
        api.preview(&edit).await,
        api.put(&edit).await,
    ] {
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"code":"capture_unavailable"})
        );
    }
    w.change_journal("alter table offline rename to capture_policy")
        .await;
    assert_eq!(api.read().await, before);
    let saved = api.apply(&edit).await;
    assert_eq!(api.read().await["edit"], saved);
}

#[tokio::test]
async fn dormant_targets_can_be_preserved_or_removed_but_not_reassigned() {
    let mut w = Workshop::new().await;
    let api = registered(&w).await;
    let edit = layered(&api.read().await["edit"]["revision"]);
    api.apply(&edit).await;
    let fresh = w.restart().await;
    let mut preserved = fresh.read().await["edit"].clone();
    preserved["workshop"] = json!([]);
    let saved = fresh.apply(&preserved).await;
    for field in ["assignments", "devices", "series"] {
        let mut invalid = saved.clone();
        let key = if field == "series" {
            &mut invalid[field][0]["series"]
        } else {
            &mut invalid[field][0]
        };
        key["device"]["generation"] = json!(Uuid::from_u128(91));
        for response in [fresh.preview(&invalid).await, fresh.put(&invalid).await] {
            assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
            assert_eq!(
                response.json::<Value>().await.unwrap()["code"],
                "invalid_capture_settings"
            );
        }
    }
    assert_eq!(fresh.read().await["edit"], saved);
    let mut removed = saved;
    for field in ["assignments", "devices", "series"] {
        removed[field] = json!([]);
    }
    let result = fresh.apply(&removed).await;
    assert_eq!(fresh.read().await["edit"], result);
}

#[tokio::test]
async fn registration_and_rebinding_each_invalidate_an_open_edit() {
    let w = Workshop::new().await;
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (api, recorder) = w.recorder().await;
    for revision in [10, 13] {
        let mut edit = api.read().await["edit"].clone();
        edit["workshop"] = json!([{"phase":"idle", "purpose":"history", "sampling":"full"}]);
        let preview = ok(api.preview(&edit).await).await;
        assert_eq!(preview["revision"], edit["revision"]);
        bind_meter(&recorder, revision).await;
        conflict(api.preview(&edit).await).await;
        conflict(api.put(&edit).await).await;
        let current = api.read().await;
        assert_ne!(current["edit"]["revision"], edit["revision"]);
        assert_eq!(current["edit"]["workshop"], json!([]));
        assert_eq!(current["channels"][0]["bindings"], bindings(revision));
    }
}

#[tokio::test]
async fn a_successful_preview_does_not_authorize_apply_after_demotion() {
    let w = Workshop::new().await;
    let (mut api, _) = w.recorder().await;
    let before = api.read().await;
    let mut edit = before["edit"].clone();
    edit["workshop"] = json!([{"phase":"print", "purpose":"history", "sampling":"full"}]);
    assert_eq!(
        ok(api.preview(&edit).await).await,
        json!({"revision": edit["revision"], "impacts": [], "preserved": []})
    );
    sqlx::query("update profiles set workshop_role='member' where workshop_role='admin'")
        .execute(&w.db.host_pool)
        .await
        .unwrap();
    assert_eq!(api.put(&edit).await.status(), StatusCode::FORBIDDEN);
    api.cookie = w.admin().await;
    assert_eq!(api.read().await, before);
}

#[tokio::test]
async fn a_settings_edit_changes_which_polls_reach_the_existing_printer_graph() {
    let w = Workshop::new().await;
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let identity = w.app.state.identity.clone();
    let history = w
        .owner
        .printer_history(
            access,
            identity.clone(),
            NonZeroU16::MIN,
            GraphPolicy::new(vec![], None).unwrap(),
        )
        .await
        .unwrap();
    let routes = prism3d_host::capture::local_routes(identity, Some(history.clone()));
    let api = w.serve(routes).await;
    let first = Input {
        scope: BindingScope {
            resource: Resource::Machine(id(7)),
            revision: id(8),
            series: series(id(7), id(8), Capability::Temperature, id(9)),
            from: DateTime::UNIX_EPOCH,
            until: None,
        },
        at: DateTime::UNIX_EPOCH,
        id: id(10),
        phase: Some(Phase::Print),
        reading: Some(Reading::Available {
            value: Finite::new(215.0).unwrap(),
            target: Finite::new(220.0),
            quality: Quality::Measured,
        }),
    };
    assert_eq!(history.observe(first).await, Ok(false));
    let view = api.read().await;
    assert_eq!(view["channels"][0]["phase"], "print");
    assert_eq!(view["channels"][0]["series"]["capability"], "temperature");
    let mut edit = view["edit"].clone();
    edit["workshop"] = json!([{"phase":"print", "purpose":"history", "sampling":"full"}]);
    let preview = ok(api.preview(&edit).await).await;
    assert_eq!(
        preview["impacts"][0]["series"],
        view["channels"][0]["series"]
    );
    assert_eq!(
        preview["impacts"][0]["changes"],
        json!([{"phase":"print", "purpose":"history", "rules":[],
                "before":{"sampling":"off", "origin":"workshop"},
                "after":{"sampling":"full", "origin":"workshop"}}])
    );
    let saved = api.apply(&edit).await;
    assert_eq!(api.read().await["edit"], saved);

    // Fixed poll times bracket the server-assigned policy boundary.
    let next = Input {
        at: DateTime::<Utc>::from_timestamp(4_102_444_800, 0).unwrap(),
        id: id(11),
        ..first
    };
    assert_eq!(history.observe(next).await, Ok(true));
    let grant = issuer.issue(next.scope, ReadPurpose::History).unwrap();
    let range = TimeRange::new(first.at, next.at + TimeDelta::seconds(1)).unwrap();
    let graph = history
        .graph(&grant, range, 360.try_into().unwrap())
        .await
        .unwrap();
    assert_eq!(graph.slice.summary.unwrap().count.get(), 1);
    assert_eq!(graph.latest.unwrap().id, next.id);
}
