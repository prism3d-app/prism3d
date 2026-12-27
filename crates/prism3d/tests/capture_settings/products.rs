//! Separate product mounts over the same installation and recorder revision.
use std::sync::Arc;

use super::*;

async fn product(w: &Workshop, recorder: &Arc<Mutex<Recorder>>, offer: Offer) -> Api {
    w.serve(prism3d_host::capture::local_routes(
        w.app.state.identity.clone(),
        Some(prism3d_observations::capture::administration(
            recorder.clone(),
        )),
        offer,
    ))
    .await
}

async fn shared_meter(w: &Workshop) -> (Api, Api, Api) {
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (workshop, recorder) = w.recorder().await;
    bind_meter(&recorder, 10).await;
    let printers = product(w, &recorder, Offer::Printers).await;
    let filament = product(w, &recorder, Offer::Filament).await;
    (workshop, printers, filament)
}

pub(super) fn check_presets(view: &Value, phases: &[&str], purposes: &[&str]) {
    assert_eq!(view["phases"], json!(phases));
    assert_eq!(view["purposes"], json!(purposes));
    let presets = view["presets"].as_array().unwrap();
    assert_eq!(presets.len(), 3);
    for (name, destinations, sampling) in [
        ("monitoring_only", purposes, "off"),
        ("diagnostics", &["history"], "full"),
        ("full_archival", &["archive"], "full"),
    ] {
        let preset = presets.iter().find(|p| p["name"] == name).unwrap();
        let cells = preset["schedule"].as_array().unwrap();
        assert_eq!(cells.len(), phases.len() * destinations.len());
        for phase in phases {
            for purpose in destinations {
                let cell = json!({"phase":phase,"purpose":purpose,"sampling":sampling});
                assert!(cells.contains(&cell), "{name}: {cell}");
            }
        }
    }
}

#[tokio::test]
async fn each_product_offers_the_same_cells_in_presets_and_on_a_shared_meter() {
    let w = Workshop::new().await;
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (_, recorder) = w.recorder().await;
    let phases: &[&str] = &["idle", "preparation", "print", "pause", "fault", "cooldown"];
    let purposes: &[&str] = &["history", "pre_event", "detector", "archive"];
    let offers = [
        (Offer::Workshop, phases, purposes, bindings(10)),
        (
            Offer::Printers,
            phases,
            &["history", "pre_event", "archive"],
            json!([bindings(10)[0]]),
        ),
        (
            Offer::Filament,
            &["idle"],
            &["history", "detector", "archive"],
            json!([bindings(10)[1]]),
        ),
    ];
    let mut mounts = Vec::new();
    for (offer, phases, purposes, bindings) in offers {
        let api = product(&w, &recorder, offer).await;
        let empty = api.read().await;
        assert_eq!(empty["channels"], json!([]));
        assert_eq!(empty["edit"]["workshop"], json!([]));
        check_presets(&empty, phases, purposes);
        mounts.push((api, offer, phases, purposes, bindings));
    }
    bind_meter(&recorder, 10).await;
    for (api, offer, phases, purposes, expected) in mounts {
        let view = api.read().await;
        check_presets(&view, phases, purposes);
        let channel = &view["channels"][0];
        assert_eq!(channel["series"], meter());
        let visible = channel["bindings"].as_array().unwrap();
        let expected = expected.as_array().unwrap();
        assert_eq!(visible.len(), expected.len());
        for binding in expected {
            assert!(visible.contains(binding));
        }
        let rules = channel["rules"].as_array().unwrap();
        if offer != Offer::Printers {
            assert_eq!(rules.len(), 1);
            assert_eq!(rules[0]["binding"], bindings(10)[1]);
            assert_eq!(rules[0]["rule"], json!(id::<Uuid>(11)));
        } else {
            assert!(rules.is_empty());
        }
        let cells = channel["effective"].as_array().unwrap();
        assert_eq!(cells.len(), phases.len() * purposes.len());
        for (phase, purpose) in phases
            .iter()
            .flat_map(|phase| purposes.iter().map(move |purpose| (phase, purpose)))
        {
            assert!(cells.contains(&json!({
                "phase":phase, "purpose":purpose, "sampling":"off", "origin":"workshop"
            })));
        }
    }
}

async fn invalid(api: &Api, edit: &Value) {
    for reply in [api.preview(edit).await, api.put(edit).await] {
        assert_eq!(reply.status(), StatusCode::UNPROCESSABLE_ENTITY, "{edit}");
        assert_eq!(
            reply.json::<Value>().await.unwrap(),
            json!({"code":"invalid_capture_settings"})
        );
    }
}

#[tokio::test]
async fn unsupported_cells_and_buffer_limits_cannot_be_added_at_any_layer() {
    let w = Workshop::new().await;
    let (workshop, printers, filament) = shared_meter(&w).await;
    let edit = layered(&workshop.read().await["edit"]["revision"]);
    let saved = workshop.apply(&edit).await;

    for (path, target) in [
        ("/workshop", json!("workshop")),
        ("/profiles/0/schedule", json!({"profile":id::<Uuid>(12)})),
        ("/devices/0/schedule", json!({"device":device()})),
        ("/series/0/schedule", json!({"series":meter()})),
    ] {
        for (api, phase, purpose) in [
            (&printers, "idle", "detector"),
            (&filament, "idle", "pre_event"),
            (&filament, "print", "history"),
        ] {
            let mut bad = saved.clone();
            let schedule = bad.pointer_mut(path).unwrap().as_array_mut().unwrap();
            schedule.push(json!({"phase":phase,"purpose":purpose,"sampling":"full"}));
            invalid(api, &bad).await;
        }
        let mut bad = saved.clone();
        bad["retention"] = json!([{"target":target,"pre_event":{"seconds":15,"max_records":1}}]);
        invalid(&filament, &bad).await;
    }
    assert_eq!(workshop.read().await["edit"], saved);
}

async fn set_print_buffer(printers: &Api, saved: &Value) -> Value {
    let mut draft = printers.read().await["edit"].clone();
    assert_eq!(&draft, saved);
    let mut bad = draft.clone();
    bad["series"] = json!([]);
    invalid(printers, &bad).await;
    bad = draft.clone();
    bad["profiles"][0]["schedule"][0]["sampling"] = json!("full");
    invalid(printers, &bad).await;

    // Unassigning would silently change the profile's fault detector.
    let mut unassigned = draft.clone();
    unassigned["assignments"] = json!([]);
    invalid(printers, &unassigned).await;

    draft["workshop"][0]["phase"] = json!("print");
    draft["retention"] = json!([{
        "target":{"device":device()}, "pre_event":{"seconds":15,"max_records":1}
    }]);
    let review = ok(printers.preview(&draft).await).await;
    assert_eq!(review["impacts"][0]["bindings"], json!([bindings(10)[0]]));
    let changes = review["impacts"][0]["changes"].as_array().unwrap();
    assert_eq!(changes.len(), 2);
    assert!(changes.contains(&json!({
        "phase":"print","purpose":"history","rules":[],
        "before":{"origin":"workshop","sampling":"off"},
        "after":{"origin":"workshop","sampling":"full"}
    })));
    assert_eq!(
        review["impacts"][0]["retention"]["after"]["pre_event"],
        json!({"origin":"device","seconds":15,"max_records":1})
    );
    assert_eq!(
        review["preserved"],
        json!([{
            "series":meter(), "phase":"print","purpose":"pre_event",
            "sampling":{"interval_seconds":15},"origin":"device"
        }])
    );
    assert_eq!(&printers.read().await["edit"], saved);
    printers.apply(&draft).await
}

#[tokio::test]
async fn product_edits_preserve_other_products_overrides_and_share_one_revision() {
    let mut w = Workshop::new().await;
    let (workshop, printers, filament) = shared_meter(&w).await;
    let mut edit = layered(&workshop.read().await["edit"]["revision"]);
    edit["series"][0]["schedule"] =
        json!([{"phase":"idle","purpose":"detector","sampling":"on_change"}]);
    let initial = workshop.apply(&edit).await;
    let saved = set_print_buffer(&printers, &initial).await;
    let mut draft = filament.read().await["edit"].clone();
    assert_eq!(draft, saved);
    for (path, value) in [
        ("/workshop", json!([])),
        ("/devices/0/schedule/0/sampling", json!("off")),
        ("/devices", json!([])),
        ("/retention/0/pre_event/seconds", json!(16)),
        ("/retention", json!([])),
    ] {
        let mut bad = draft.clone();
        *bad.pointer_mut(path).unwrap() = value;
        invalid(&filament, &bad).await;
    }

    draft["series"][0]["schedule"][0]["sampling"] = json!("full");
    draft["retention"][0]["graph"] = json!({"tiers":[],"retain_seconds":60});
    let review = ok(filament.preview(&draft).await).await;
    assert_eq!(review["preserved"], json!([]));
    assert_eq!(
        review["impacts"][0]["retention"]["after"],
        json!({"graph":{"origin":"device","tiers":[],"retain_seconds":60}})
    );
    assert_eq!(review["impacts"][0]["bindings"], json!([bindings(10)[1]]));
    assert_eq!(
        review["impacts"][0]["changes"],
        json!([{
            "phase":"idle","purpose":"detector",
            "before":{"origin":"series","sampling":"on_change"},
            "after":{"origin":"series","sampling":"full"},
            "rules":[{"binding":bindings(10)[1],"rule":id::<Uuid>(11),
                      "before":"too_coarse","after":"sufficient"}]
        }])
    );
    let updated = filament.apply(&draft).await;
    conflict(printers.preview(&saved).await).await;
    conflict(printers.put(&saved).await).await;
    let view = filament.read().await;
    assert_eq!(view["edit"], updated);
    assert_eq!(
        view["channels"][0]["retention"],
        review["impacts"][0]["retention"]["after"]
    );
    assert_eq!(view["channels"][0]["rules"][0]["eligibility"], "sufficient");
    let cells = view["channels"][0]["effective"].as_array().unwrap();
    assert_eq!(cells.len(), 3);
    assert!(cells.contains(&json!({
        "phase":"idle","purpose":"detector","sampling":"full","origin":"series"
    })));
    assert_eq!(workshop.read().await["edit"], updated);
    let reopened = w.restart().await.read().await;
    let mut expected = updated;
    expected["revision"] = reopened["edit"]["revision"].clone();
    assert_eq!(reopened["edit"], expected);
}

#[tokio::test]
async fn a_drying_profile_cannot_change_a_meter_print_buffer_by_reassignment() {
    let w = Workshop::new().await;
    let (workshop, _, filament) = shared_meter(&w).await;
    let mut edit = workshop.read().await["edit"].clone();
    let profile = id::<Uuid>(12);
    edit["profiles"] = json!([{"id":profile,"name":"Prints","schedule":[]}]);
    edit["retention"] = json!([{
        "target":{"profile":profile},"pre_event":{"seconds":12,"max_records":1}
    }]);
    let saved = workshop.apply(&edit).await;
    let mut proposed = saved.clone();
    proposed["assignments"] = json!([{"device":device(),"profile":profile}]);
    invalid(&filament, &proposed).await;
    assert_eq!(workshop.read().await["edit"], saved);
}

#[tokio::test]
async fn a_machine_only_registration_cannot_be_targeted_by_a_drying_edit_even_without_an_impact() {
    let w = Workshop::new().await;
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (workshop, recorder) = w.recorder().await;
    let (mut scope, _) = bind_meter(&recorder, 10).await;
    scope.resource = Resource::Machine(id(7));
    scope.revision = id(8);
    recorder
        .lock()
        .await
        .register(
            scope.series,
            vec![Consumer {
                scope,
                requirements: vec![],
            }],
            Phase::Idle,
            DateTime::UNIX_EPOCH,
        )
        .await
        .unwrap();
    let filament = product(&w, &recorder, Offer::Filament).await;
    assert_eq!(filament.read().await["channels"], json!([]));
    let original = workshop.read().await["edit"].clone();
    let mut draft = original.clone();
    let profile = id::<Uuid>(12);
    draft["profiles"] = json!([{"id":profile,"name":"Idle","schedule":[]}]);
    for (key, entry) in [
        ("assignments", json!({"device":device(), "profile":profile})),
        ("devices", json!({"device":device(), "schedule":[]})),
        ("series", json!({"series":meter(), "schedule":[]})),
        (
            "workshop",
            json!({"phase":"idle", "purpose":"history", "sampling":"full"}),
        ),
    ] {
        let mut changed = draft.clone();
        changed[key] = json!([entry]);
        invalid(&filament, &changed).await;
    }
    assert_eq!(workshop.read().await["edit"], original);
}
