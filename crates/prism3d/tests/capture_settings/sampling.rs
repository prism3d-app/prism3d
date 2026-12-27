//! Follow one bound meter through Settings, then read the actual destinations.
use std::num::NonZeroU32;

use prism3d_contracts::observations::measurements_v1::{
    CoverageGap, GapReason, HistoryPoint, HistoryReader, HistorySlice, Observation, ProducerGrant,
    ReplayError, ReplayPage, ReplayReader,
};
use prism3d_observations::capture::Receipt;

use super::*;

async fn reassign(api: &Api) -> Value {
    let mut edit = api.read().await["edit"].clone();
    edit["workshop"] = json!([{"phase":"idle", "purpose":"detector", "sampling":"full"}]);
    edit["profiles"] = json!([
        {"id":id::<Uuid>(12), "name":"Dryers", "schedule":[
            {"phase":"idle", "purpose":"history", "sampling":"on_change"}
        ]},
        {"id":id::<Uuid>(13), "name":"Diagnostics", "schedule":[
            {"phase":"idle", "purpose":"history", "sampling":"full"}
        ]}
    ]);
    edit["assignments"] = json!([{"device":device(), "profile":id::<Uuid>(12)}]);
    edit = api.apply(&edit).await;
    edit["series"] = json!([{"series":meter(), "schedule":[
        {"phase":"idle", "purpose":"history", "sampling":"off"}
    ]}]);
    let preview = ok(api.preview(&edit).await).await;
    assert_eq!(
        preview["impacts"][0]["changes"],
        json!([{"phase":"idle", "purpose":"history", "rules":[],
            "before":{"sampling":"on_change", "origin":{"profile":id::<Uuid>(12)}},
            "after":{"sampling":"off", "origin":"series"}}])
    );
    edit = api.apply(&edit).await;
    edit["assignments"][0]["profile"] = json!(id::<Uuid>(13));
    let preview = ok(api.preview(&edit).await).await;
    assert_eq!(preview["impacts"], json!([]));
    assert_eq!(
        preview["preserved"],
        json!([{"series":meter(), "phase":"idle", "purpose":"history",
                "sampling":"off", "origin":"series"}])
    );
    let saved = api.apply(&edit).await;
    let view = api.read().await;
    assert_eq!(view["edit"]["assignments"], saved["assignments"]);
    assert_eq!(view["edit"]["series"], saved["series"]);
    view
}

// Scope both reads after the server-assigned edits, excluding the initial
// disabled window. A prior gap would also reject a healthy detector replay.
fn sample_window() -> TimeRange {
    let from = DateTime::from_timestamp(4_102_444_800, 0).unwrap();
    TimeRange::new(from, from + TimeDelta::seconds(2)).unwrap()
}

async fn readings(
    w: &Workshop,
    recorder: &Mutex<Recorder>,
    grant: &ProducerGrant,
    mut scope: BindingScope,
) -> (
    [Observation; 2],
    HistorySlice,
    Result<ReplayPage, ReplayError>,
) {
    let range = sample_window();
    scope.from = range.start();
    scope.until = Some(range.end());
    let first = Observation {
        series: scope.series,
        id: id(20),
        observed_at: scope.from,
        reading: Reading::Available {
            value: Finite::new(54.0).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    };
    // Identical readings distinguish full detail from change-only sampling.
    let second = Observation {
        id: id(21),
        observed_at: scope.from + TimeDelta::seconds(1),
        ..first
    };
    let rows = [first, second];
    for row in rows {
        assert_eq!(
            recorder.lock().await.submit(grant, row).await,
            Ok(Receipt::Committed)
        );
    }
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let reader = w.owner.reader(access);
    let graph = issuer.issue(scope, ReadPurpose::History).unwrap();
    let slice = reader.range(&graph, range, NonZeroU32::MAX).await.unwrap();
    let detector = issuer.issue(scope, ReadPurpose::Recovery).unwrap();
    let replay = reader.catch_up(&detector, None, NonZeroU32::MAX).await;
    (rows, slice, replay)
}

#[tokio::test]
async fn reassigning_a_meter_preserves_graph_off_and_every_required_automation_input() {
    let w = Workshop::new().await;
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (api, recorder) = w.recorder().await;
    let (scope, grant) = bind_meter(&recorder, 10).await;
    let view = reassign(&api).await;
    let channel = &view["channels"][0];
    assert!(
        channel["effective"].as_array().unwrap().contains(
            &json!({"phase":"idle","purpose":"history","sampling":"off","origin":"series"})
        )
    );
    assert_eq!(channel["rules"][0]["eligibility"], "sufficient");

    let (rows, graph, replay) = readings(&w, &recorder, &grant, scope).await;
    assert_eq!(graph.points, []);
    assert_eq!(
        graph.gaps,
        [CoverageGap {
            over: sample_window(),
            reason: GapReason::NotCaptured,
        }]
    );
    let page = replay.unwrap();
    let inputs: Vec<_> = page
        .inputs()
        .iter()
        .map(|input| input.observation)
        .collect();
    assert_eq!(inputs, rows);
}

#[tokio::test]
async fn resetting_to_full_graph_history_cannot_replace_disabled_automation_input() {
    let w = Workshop::new().await;
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let (api, recorder) = w.recorder().await;
    let (scope, grant) = bind_meter(&recorder, 10).await;
    let mut edit = reassign(&api).await["edit"].clone();
    edit["series"][0]["schedule"] = json!([]);
    let preview = ok(api.preview(&edit).await).await;
    assert_eq!(
        preview["impacts"][0]["changes"],
        json!([{"phase":"idle", "purpose":"history", "rules":[],
            "before":{"sampling":"off", "origin":"series"},
            "after":{"sampling":"full", "origin":{"profile":id::<Uuid>(13)}}}])
    );
    let reset = api.apply(&edit).await;
    edit = api.read().await["edit"].clone();
    assert_eq!(edit["series"], reset["series"]);
    edit["workshop"][0]["sampling"] = json!("off");
    let preview = ok(api.preview(&edit).await).await;
    assert_eq!(
        preview["impacts"][0]["changes"][0]["rules"],
        json!([{"rule":id::<Uuid>(11), "binding":bindings(10)[1],
                "before":"sufficient", "after":"disabled"}])
    );
    let saved = api.apply(&edit).await;
    let view = api.read().await;
    assert_eq!(view["edit"]["workshop"], saved["workshop"]);
    assert_eq!(view["edit"]["revision"], saved["revision"]);
    let channel = &view["channels"][0];
    assert!(channel["effective"].as_array().unwrap().contains(
        &json!({"phase":"idle","purpose":"history","sampling":"full","origin":{"profile":id::<Uuid>(13)}})
    ));
    assert_eq!(channel["rules"][0]["eligibility"], "disabled");
    assert_eq!(channel["rules"][0]["interrupted"], true);

    let (rows, graph, replay) = readings(&w, &recorder, &grant, scope).await;
    assert_eq!(graph.points, rows.map(HistoryPoint::Sample));
    assert_eq!(replay, Err(ReplayError::Gap));
}
