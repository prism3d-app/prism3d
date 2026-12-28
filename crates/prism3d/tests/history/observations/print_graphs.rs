//! The job, graph, and session each have an independent lifetime.

use chrono::{DateTime, Utc};
use reqwest::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{Workshop, archives::wait, bed_when, common, printing, samples};

#[path = "print_graphs/inflight.rs"]
mod inflight;
#[path = "print_graphs/retained.rs"]
mod retained;

fn instant(value: &Value) -> DateTime<Utc> {
    value.as_str().unwrap().parse().unwrap()
}

async fn get(url: &str) -> Value {
    let response = reqwest::get(url).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK, "{url}");
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    response.json().await.unwrap()
}

async fn refused(url: &str, status: StatusCode) {
    let response = reqwest::get(url).await.unwrap();
    assert_eq!(response.status(), status, "{url}");
    assert_eq!(response.headers()["cache-control"], "private, no-store");
}

fn url(w: &Workshop, print: &Value, sensor: &Value) -> String {
    format!(
        "{}/api/printers/{}/prints/{}/graph?capability={}&channel={}",
        w.app.url,
        print["printer_id"].as_str().unwrap(),
        print["job_id"].as_str().unwrap(),
        sensor["capability"].as_str().unwrap(),
        sensor["id"].as_str().unwrap()
    )
}

async fn selected(w: &Workshop, id: &str) -> Value {
    let path = format!("{}/api/printers/{id}/prints/current", w.app.url);
    wait(async || {
        let response = reqwest::get(&path).await.unwrap();
        match response.status() {
            StatusCode::OK => Some(response.json().await.unwrap()),
            StatusCode::NOT_FOUND => None,
            status => panic!("unexpected selection status: {status}"),
        }
    })
    .await
}

fn bed(print: &Value) -> &Value {
    print["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["label"] == "Bed")
        .unwrap()
}

#[tokio::test]
async fn each_head_bed_chamber_and_fan_keeps_its_own_unit_and_target() {
    use prism3d_contracts::observations::capture_v1::{Phase, Purpose, Sampling};
    let w = Workshop::new().await;
    let mut settings = w.history.settings(&w.editor).await.unwrap();
    settings
        .configuration
        .workshop
        .insert((Phase::Print, Purpose::History), Sampling::Full);
    w.history
        .apply(&w.editor, settings, Utc::now())
        .await
        .unwrap();
    let (id, _printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| super::points(g).len() >= 2).await;
    let print = selected(&w, &id).await;
    let channels = print["channels"].as_array().unwrap();
    assert_eq!(channels.len(), 4);
    for sensor in channels {
        let path = url(&w, &print, sensor);
        let graph = wait(async || {
            let graph = get(&path).await;
            graph["latest"].is_object().then_some(graph)
        })
        .await;
        let (unit, value, target) = match sensor["label"].as_str().unwrap() {
            "Bed" => ("celsius", 60.0, Some(65.0)),
            "Chamber" => ("celsius", 32.0, None),
            "Part fan" => ("percent", 80.0, None),
            "Nozzle T1" => ("celsius", 210.0, Some(215.0)),
            other => panic!("unexpected sensor: {other}"),
        };
        assert_eq!(graph["unit"], unit);
        assert_eq!(graph["channel"], sensor["id"]);
        assert_eq!(graph["latest"]["value"], value);
        assert_eq!(graph["latest"]["target"], json!(target));
    }
}

#[tokio::test]
async fn provisional_readings_resume_from_the_same_job_and_exclude_the_preopening_poll() {
    let mut w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    let print = selected(&w, &id).await;
    assert_eq!(print["recorded"], false);
    let path = url(&w, &print, bed(&print));
    printer.send(Some(("printing", 64.0))).unwrap();
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 64.0).await;
    let first = get(&path).await;
    assert_eq!(first["from"], print["started_at"]);
    assert_eq!(first["job_id"], print["job_id"]);
    assert_eq!(first["printer_id"], id);
    assert_eq!(first["unit"], "celsius");
    assert_eq!(
        first["stats"],
        json!({"count":1,"min":64.0,"max":64.0,"mean":64.0})
    );
    let at = instant(&first["points"][0]["at"]);
    assert!(at >= instant(&print["started_at"]));
    assert_eq!(
        first["points"],
        json!([{"at":at,"quality":"measured","value":64.0,"target":65.0}])
    );
    assert_eq!(first["latest"], first["points"][0]);
    let age = (instant(&first["as_of"]) - at).as_seconds_f64();
    assert!((first["age_seconds"].as_f64().unwrap() - age).abs() < 1e-9);

    w.app
        .state
        .printer
        .sessions()
        .stop(Uuid::parse_str(&id).unwrap());
    refused(&path, StatusCode::NOT_FOUND).await;
    printer.send(Some(("printing", 68.0))).unwrap();
    w.restart().await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 68.0).await;
    let resumed = get(&url(&w, &print, bed(&print))).await;
    assert_eq!(resumed["from"], first["from"]);
    assert_eq!(resumed["points"][0], first["points"][0]);
    assert_eq!(resumed["latest"]["value"], 68.0);
    assert_eq!(
        resumed["stats"],
        json!({"count":2,"min":64.0,"max":68.0,"mean":66.0})
    );
    assert_eq!(resumed["gaps"][0]["reason"], "unknown");
    assert_eq!(samples(&w.db, &id).await, 0);
}

#[tokio::test]
async fn unreadable_observations_returns_no_print_data_until_the_owner_recovers() {
    let w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    let print = selected(&w, &id).await;
    let path = url(&w, &print, bed(&print));
    printer.send(Some(("printing", 75.0))).unwrap();
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 75.0).await;
    w.change_journal("alter table observations rename to offline")
        .await;
    refused(&path, StatusCode::SERVICE_UNAVAILABLE).await;
    w.change_journal("alter table offline rename to observations")
        .await;
    let restored = get(&path).await;
    assert_eq!(restored["latest"]["value"], 75.0);
    assert_eq!(restored["stats"]["count"], 1);
}

async fn closed(w: &Workshop, id: &str, print: &Value) -> Value {
    let job = print["job_id"].as_str().unwrap();
    let record = format!("{}/api/printers/{id}/prints/{job}", w.app.url);
    wait(async || {
        let now = get(&record).await;
        now["ended_at"].is_string().then_some(now)
    })
    .await
}

#[tokio::test]
async fn one_bed_series_serves_both_attempts_without_mixing_their_readings() {
    use super::archives::printer;
    let mut w = Workshop::new().await;
    let (device, report) = tokio::sync::watch::channel(("printing", 1.0, 42.0));
    let id = super::add(&w.app, &common::serve_fake(printer(report)).await).await;
    bed_when(&w.app, &id, |g| {
        g["stats"]["now"] == 42.0 && g["job_started"].is_i64()
    })
    .await;
    let first = selected(&w, &id).await;
    assert_eq!(first["recorded"], true);
    assert_eq!(first["name"], "same.gcode");
    device.send(("printing", 1.0, 51.25)).unwrap();
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 51.25).await;
    let before = get(&url(&w, &first, bed(&first))).await;
    assert_eq!(w.series_count().await, 1);
    w.app.state.printer.sessions().stop(id.parse().unwrap());
    device.send(("printing", 1.0, 63.5)).unwrap();
    w.restart().await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 63.5).await;
    assert_eq!(selected(&w, &id).await, first);
    let path = url(&w, &first, bed(&first));
    let resumed = get(&path).await;
    assert_eq!(resumed["points"][0], before["latest"]);
    assert_eq!(resumed["latest"]["value"], 63.5);
    assert_eq!(resumed["gaps"][0]["reason"], "unknown");
    device.send(("error", 1.0, 35.0)).unwrap();
    let closed = closed(&w, &id, &first).await;
    assert_eq!(closed["outcome"], "failed");
    device.send(("printing", 0.0, 88.0)).unwrap();
    bed_when(&w.app, &id, |g| {
        g["stats"]["now"] == 88.0 && g["job_started"].is_i64()
    })
    .await;
    let retry = selected(&w, &id).await;
    assert_ne!(first["job_id"], retry["job_id"]);
    assert_eq!(retry["name"], "same.gcode");
    assert_eq!(retry["recorded"], false);
    assert_eq!(bed(&retry), bed(&first));
    let graph = get(&path).await;
    assert_eq!(graph["from"], first["started_at"]);
    assert_eq!(graph["to"], closed["ended_at"]);
    assert_eq!(
        graph["stats"],
        json!({"count":2,"min":51.25,"max":63.5,"mean":57.375})
    );
    assert_eq!(graph["points"], resumed["points"]);
    assert_eq!(graph["latest"], resumed["latest"]);
    device.send(("cancelled", 0.0, 30.0)).unwrap();
    wait(async || {
        let response = reqwest::get(format!("{}/api/printers/{id}/prints/current", w.app.url))
            .await
            .unwrap();
        (response.status() == StatusCode::NOT_FOUND).then_some(())
    })
    .await;
    refused(&url(&w, &retry, bed(&retry)), StatusCode::NOT_FOUND).await;
    assert_eq!(get(&path).await["points"], graph["points"]);
    assert_eq!(w.series_count().await, 1);
    assert_eq!(samples(&w.db, &id).await, 0);
}

#[tokio::test]
async fn a_recorded_outage_and_a_disabled_phase_each_break_the_line_without_adding_values() {
    let w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    let print = selected(&w, &id).await;
    let path = url(&w, &print, bed(&print));
    printer.send(Some(("printing", 50.0))).unwrap();
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 50.0).await;
    printer.send(None).unwrap();
    bed_when(&w.app, &id, |g| super::gap(g, "outage").is_some()).await;
    let down = get(&path).await;
    assert_eq!(down["latest"]["quality"], "unavailable");
    assert_eq!(down["gaps"][0]["from"], down["latest"]["at"]);
    assert_eq!(down["gaps"][0]["to"], down["to"]);
    printer.send(Some(("printing", 54.0))).unwrap();
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 54.0).await;
    printer.send(Some(("paused", 54.0))).unwrap();
    bed_when(&w.app, &id, |g| super::gap(g, "not_captured").is_some()).await;
    printer.send(Some(("paused", 99.0))).unwrap();
    common::listed_when(&w.app, super::WAIT, |p| p["bed_temp"] == 99.0).await;
    printer.send(Some(("paused", 58.0))).unwrap();
    common::listed_when(&w.app, super::WAIT, |p| p["bed_temp"] == 58.0).await;
    printer.send(Some(("printing", 58.0))).unwrap();
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 58.0).await;
    let graph = get(&path).await;
    assert_eq!(
        graph["stats"],
        json!({"count":3,"min":50.0,"max":58.0,"mean":54.0})
    );
    assert_eq!(graph["gaps"][0]["reason"], "outage");
    assert_eq!(graph["gaps"][1]["reason"], "not_captured");
    assert_eq!(graph["points"][2]["break_before"], true);
    assert_eq!(graph["points"][3]["break_before"], true);
    let off = &graph["gaps"][1];
    let zoom = get(&format!(
        "{path}&from={}&to={}",
        off["from"].as_str().unwrap(),
        off["to"].as_str().unwrap()
    ))
    .await;
    assert_eq!(zoom["gaps"], json!([off]));
    assert_eq!(zoom["points"], json!([]));
    for key in ["latest", "stats", "age_seconds"] {
        assert_eq!(zoom.get(key), Some(&Value::Null));
    }
}
