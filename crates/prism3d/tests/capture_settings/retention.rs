use super::*;
use prism3d_contracts::observations::measurements_v1::{GapReason, HistoryPoint, Observation};

fn graph() -> Value {
    json!({"tiers":[
        {"after_seconds":0, "bucket_seconds":2},
        {"after_seconds":10, "bucket_seconds":5}
    ], "retain_seconds":30})
}

fn limits() -> Value {
    json!([
        {"target":"workshop","graph":{"tiers":[],"retain_seconds":null}},
        {"target":{"profile":id::<Uuid>(12)},"graph":graph(),"pre_event":{"seconds":15,"max_records":1}},
        {"target":{"device":device()},"pre_event":{"seconds":10,"max_records":1}},
        {"target":{"series":meter()},"pre_event":{"seconds":5,"max_records":1}}
    ])
}

fn inherited() -> Value {
    json!({
        "graph":{"origin":"release","tiers":[],"retain_seconds":null},
        "pre_event":{"origin":"release","seconds":3600,"max_records":1}
    })
}

async fn invalid(api: &Api, edit: &Value) {
    for response in [api.preview(edit).await, api.put(edit).await] {
        assert_eq!(
            response.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "{edit}"
        );
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"code":"invalid_capture_settings"})
        );
    }
}

#[tokio::test]
async fn retention_only_preview_resolves_each_origin_and_preserves_dormant_overrides_on_restart() {
    let mut w = Workshop::new().await;
    let api = registered(&w).await;
    let view = api.read().await;
    assert_eq!(
        view["retention_options"],
        json!({
            "max_tiers":32, "max_graph_seconds":4294967295_u32, "max_records":1, "max_pre_event_seconds":3600
        })
    );
    assert_eq!(view["channels"][0]["retention"], inherited());
    let mut draft = api.apply(&layered(&view["edit"]["revision"])).await;
    draft["retention"] = limits();
    let mut effective = inherited();
    effective["graph"] = graph();
    effective["graph"]["origin"] = json!({"profile":id::<Uuid>(12)});
    effective["pre_event"] = json!({"origin":"series", "seconds":5, "max_records":1});
    let review = ok(api.preview(&draft).await).await;
    assert_eq!(
        review["impacts"],
        json!([{
            "series":meter(),"bindings":bindings(10),"changes":[],
            "retention":{"before":inherited(),"after":effective}
        }])
    );
    assert_eq!(api.read().await["channels"][0]["retention"], inherited());
    let saved = api.apply(&draft).await;
    conflict(api.preview(&draft).await).await;
    conflict(api.put(&draft).await).await;
    assert_eq!(api.read().await["edit"], saved);
    check_restart(&mut w, effective).await;
}

async fn check_restart(w: &mut Workshop, effective: Value) {
    let fresh = w.restart().await;
    let mut dormant = fresh.read().await["edit"].clone();
    assert_eq!(dormant["retention"], limits());
    dormant["retention"][3]["pre_event"]["seconds"] = json!(6);
    invalid(&fresh, &dormant).await;
    dormant["retention"] = limits();
    dormant["profiles"][0]["name"] = json!("New name");
    fresh.apply(&dormant).await;
    let (fresh, recorder) = w.recorder().await;
    let (scope, grant) = bind_meter_at(&recorder, 10, Utc::now()).await;
    let view = fresh.read().await;
    assert_eq!(view["channels"][0]["retention"], effective);
    let mut draft = view["edit"].clone();
    draft["workshop"] = json!([{"phase":"idle","purpose":"pre_event","sampling":"full"}]);
    let saved = fresh.apply(&draft).await;
    reset_and_unassign(&fresh, saved).await;
    let mut edit = fresh.read().await["edit"].clone();
    edit["assignments"] = draft["assignments"].clone();
    edit["retention"] = limits();
    fresh.apply(&edit).await;
    let mut recorder = recorder.lock().await;
    check_buffer(&mut recorder, scope, &grant).await;
}

async fn check_buffer(
    recorder: &mut Recorder,
    scope: BindingScope,
    grant: &prism3d_contracts::observations::measurements_v1::ProducerGrant,
) {
    let row = Observation {
        series: scope.series,
        id: id(60),
        observed_at: future(),
        reading: Reading::Unavailable,
    };
    recorder.submit(grant, row).await.unwrap();
    assert_eq!(
        recorder.policy().buffered(scope.series).unwrap().next(),
        Some(&row)
    );
    recorder
        .transition(
            grant,
            scope.series,
            Phase::Print,
            future() + TimeDelta::seconds(6),
        )
        .await
        .unwrap();
    assert_eq!(
        recorder.policy().buffered(scope.series).unwrap().next(),
        None
    );
}

async fn reset_and_unassign(api: &Api, mut edit: Value) {
    for (origin, seconds) in [
        (json!("device"), 10),
        (json!({"profile":id::<Uuid>(12)}), 15),
    ] {
        edit["retention"].as_array_mut().unwrap().pop();
        let preview = ok(api.preview(&edit).await).await;
        assert_eq!(
            preview["impacts"][0]["retention"]["after"]["pre_event"],
            json!({"origin":origin,"seconds":seconds,"max_records":1})
        );
        edit = api.apply(&edit).await;
    }
    edit["assignments"] = json!([]);
    let preview = ok(api.preview(&edit).await).await;
    let mut workshop = inherited();
    workshop["graph"]["origin"] = json!("workshop");
    assert_eq!(preview["impacts"][0]["retention"]["after"], workshop);
    edit = api.apply(&edit).await;
    edit["retention"] = json!([]);
    let review = ok(api.preview(&edit).await).await;
    assert_eq!(
        review["impacts"][0]["retention"],
        json!({"before":workshop,"after":inherited()})
    );
    api.apply(&edit).await;
    assert_eq!(api.read().await["channels"][0]["retention"], inherited());
}

#[tokio::test]
async fn malformed_or_incomplete_replacements_cannot_reset_the_active_policy() {
    let w = Workshop::new().await;
    let api = registered(&w).await;
    let mut edit = layered(&api.read().await["edit"]["revision"]);
    edit["retention"] = limits();
    let saved = api.apply(&edit).await;
    let mut missing = saved.clone();
    missing.as_object_mut().unwrap().remove("retention");
    invalid(&api, &missing).await;
    let tiers: Vec<_> = (1..=33)
        .map(|n| json!({"after_seconds":n, "bucket_seconds":n}))
        .collect();
    for (path, value) in [
        ("/1/graph/tiers/1/after_seconds", json!(0)),
        ("/1/graph/tiers/0/after_seconds", json!(-1)),
        ("/1/graph/tiers/0/bucket_seconds", json!(0)),
        ("/1/graph/tiers/1/bucket_seconds", json!(1)),
        ("/1/graph/tiers", json!(tiers)),
        ("/1/graph/retain_seconds", json!(10)),
        ("/1/graph/retain_seconds", json!(0)),
        ("/1/graph/retain_seconds", json!(4294967296_u64)),
        ("/1/graph", json!({"tiers":[]})),
        ("/1/graph", Value::Null),
        ("/1/pre_event/seconds", json!(0)),
        ("/1/pre_event/seconds", json!(3601)),
        ("/1/pre_event/max_records", json!(0)),
        ("/1/pre_event/max_records", json!(2)),
        ("/1/pre_event", json!({"seconds":10})),
        ("/1/target/profile", json!(id::<Uuid>(13))),
        ("/2/target/device/generation", json!(id::<Uuid>(99))),
        ("/3/target/series/channel", json!(id::<Uuid>(42))),
        ("/3", json!({"target":"workshop"})),
        ("/3", limits()[0].clone()),
        ("", Value::Null),
    ] {
        let mut bad = saved.clone();
        bad["workshop"] = json!([]);
        *bad["retention"].pointer_mut(path).unwrap() = value;
        invalid(&api, &bad).await;
    }
    assert_eq!(api.read().await["edit"], saved);
}

// Beyond the server-assigned edit time and aligned to each test bucket.
fn future() -> DateTime<Utc> {
    DateTime::from_timestamp(4_102_444_800, 0).unwrap()
}

fn poll(second: i64) -> Input {
    Input {
        scope: BindingScope {
            resource: Resource::Machine(id(7)),
            revision: id(8),
            series: series(id(7), id(8), Capability::Temperature, id(9)),
            from: DateTime::UNIX_EPOCH,
            until: None,
        },
        at: future() + TimeDelta::seconds(second),
        id: id(second.try_into().unwrap()),
        phase: Some(Phase::Print),
        reading: Some(Reading::Available {
            value: Finite::new(210.0).unwrap(),
            target: None,
            quality: Quality::Measured,
        }),
    }
}

#[tokio::test]
async fn a_committed_schedule_controls_the_running_graph_and_survives_a_cold_outage() {
    let mut w = Workshop::new().await;
    let identity = w.app.state.identity.clone();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let port = w
        .owner
        .printer_history(
            access,
            identity.clone(),
            NonZeroU16::MIN,
            GraphPolicy::default(),
        )
        .await
        .unwrap();
    let api = w
        .serve(prism3d_host::capture::local_routes(
            identity.clone(),
            Some(port.clone()),
            Offer::Printers,
        ))
        .await;
    let first = Input {
        at: DateTime::UNIX_EPOCH,
        ..poll(1)
    };
    port.observe(first).await.unwrap();
    let mut draft = api.read().await["edit"].clone();
    draft["workshop"] = json!([{"phase":"print","purpose":"history","sampling":"full"}]);
    draft["retention"] = json!([{"target":"workshop", "graph":graph()}]);
    api.apply(&draft).await;
    for t in [2, 3, 21, 22, 23, 42, 43, 50] {
        assert!(port.observe(poll(t)).await.unwrap());
    }
    let grant = issuer.issue(first.scope, ReadPurpose::History).unwrap();
    let range = TimeRange::new(future(), poll(50).at).unwrap();
    let answer = port
        .graph(&grant, range, 100.try_into().unwrap())
        .await
        .unwrap();
    check_tiers(&answer);
    w.restart().await;
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let port = w
        .owner
        .printer_history(access, identity, NonZeroU16::MIN, GraphPolicy::default())
        .await
        .unwrap();
    let grant = issuer.issue(first.scope, ReadPurpose::History).unwrap();
    let reread = port
        .graph(&grant, range, 100.try_into().unwrap())
        .await
        .unwrap();
    assert_eq!(reread.slice, answer.slice);
    assert_eq!(reread.resolution, answer.resolution);
    let outage = Input {
        phase: None,
        reading: None,
        ..poll(65)
    };
    assert!(port.observe(outage).await.unwrap());
    let expired = port
        .graph(&grant, range, 100.try_into().unwrap())
        .await
        .unwrap();
    assert_eq!(expired.slice.gaps[0].over.end(), poll(35).at);
    assert_eq!(expired.slice.summary.unwrap().count.get(), 2);
}

fn check_tiers(answer: &prism3d_contracts::observations::printer_v1::Graph) {
    assert_eq!(answer.resolution, Some(TimeDelta::seconds(5)));
    assert_eq!(answer.slice.summary.unwrap().count.get(), 5);
    assert_eq!(answer.slice.gaps[0].reason, GapReason::Expired);
    assert_eq!(answer.slice.gaps[0].over.end(), poll(12).at);
    let evidence: Vec<_> = answer
        .slice
        .points
        .iter()
        .map(|p| {
            let HistoryPoint::Mean { over, .. } = p else {
                panic!("expected an age bucket")
            };
            (over.start(), over.end())
        })
        .collect();
    assert_eq!(
        evidence,
        [
            (poll(21).at, poll(23).at + TimeDelta::nanoseconds(1)),
            (poll(42).at, poll(43).at + TimeDelta::nanoseconds(1))
        ]
    );
}
