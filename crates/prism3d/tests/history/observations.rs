//! The real Machines session, Observations store, workshop stream and panel API.

use std::time::Duration;

use chrono::{TimeDelta, Utc};
use prism3d_contracts::observations::measurements_v1::{
    BindingScope, Capability, HistoryReader, ReadPurpose, Resource, ResourceOwner, bind_reader,
};
use prism3d_observations::GraphExpiry;
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::sync::watch;
use uuid::Uuid;

use super::{add, common, has, history, moonraker_reporting, sample_from, samples};
use common::{App, sse::Stream};

#[path = "observations/archives.rs"]
mod archives;
#[path = "observations/print_graphs.rs"]
mod print_graphs;
#[path = "observations/selections.rs"]
mod selections;
#[path = "observations/workshop.rs"]
mod workshop;
use workshop::Workshop;

const WAIT: Duration = Duration::from_secs(10);
type Report = Option<(&'static str, f64)>;

async fn printing(app: &App) -> (String, watch::Sender<Report>) {
    let (printer, report) = watch::channel(Some(("printing", 60.0)));
    let address = common::serve_fake(moonraker_reporting(move || *report.borrow())).await;
    let id = add(app, &address).await;
    // The card and operational journal are saved separately from the graph.
    common::listed_when(app, WAIT, |card| {
        card["bed_temp"] == 60.0 && card["job_started_at"].is_number()
    })
    .await;
    (id, printer)
}

async fn graph(app: &App, id: &str, key: &str, range: &str) -> Value {
    let query = format!("series={}&range={range}", urlencoding::encode(key));
    let response = history(app, id, &query).await;
    assert_eq!(response.status(), StatusCode::OK, "{query}");
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    response.json().await.unwrap()
}

async fn bed_when(app: &App, id: &str, ready: impl Fn(&Value) -> bool) -> Value {
    let mut last = Value::Null;
    tokio::time::timeout(WAIT, async {
        let mut poll = tokio::time::interval(Duration::from_millis(50));
        loop {
            poll.tick().await;
            last = graph(app, id, "bed", "print").await;
            if ready(&last) {
                break;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("bed graph did not update: {last}"));
    last
}

fn points(graph: &Value) -> &[Value] {
    graph["points"].as_array().unwrap()
}

fn gap<'a>(graph: &'a Value, reason: &str) -> Option<&'a Value> {
    graph["gaps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|span| span["reason"] == reason)
}

fn single_reading(graph: &Value, value: f64, target: Option<f64>) -> i64 {
    let readings: Vec<_> = points(graph)
        .iter()
        .filter(|p| p["value"].is_number())
        .collect();
    assert_eq!(readings.len(), 1, "{graph}");
    assert_eq!(readings[0]["value"], value);
    assert_eq!(readings[0].get("target"), Some(&json!(target)));
    assert_eq!(
        graph["stats"],
        json!({"now":value, "avg":value, "min":value, "max":value})
    );
    readings[0]["at"].as_i64().unwrap()
}

/// The graph has two measured changes with a genuine break between them,
/// even when all three events happen within the same displayed second.
fn interrupted(graph: &Value, reason: &str) {
    let span = gap(graph, reason).unwrap_or_else(|| panic!("no {reason} in {graph}"));
    let from = span["from"].as_i64().unwrap();
    let to = span["to"].as_i64().unwrap();
    assert!(
        graph["from"].as_i64().unwrap() <= from
            && from <= to
            && to <= graph["to"].as_i64().unwrap()
    );
    let points = points(graph);
    let before = points.iter().position(|p| p["value"] == 60.0).unwrap();
    let after = points.iter().position(|p| p["value"] == 64.0).unwrap();
    assert!(before < after, "{graph}");
    assert!(
        points[before + 1..after].iter().any(|p| {
            p.get("value") == Some(&Value::Null) && p.get("target") == Some(&Value::Null)
        }),
        "{graph}"
    );
    assert_eq!(
        graph["stats"],
        json!({"now":64.0, "avg":62.0, "min":60.0, "max":64.0})
    );
}

#[tokio::test]
async fn panel_keys_keep_measurements_and_targets_over_every_range() {
    let w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    let card = common::listed_when(&w.app, WAIT, |p| p["toolheads"][0]["label"].is_string()).await;
    let nozzle = card["toolheads"][0]["label"].as_str().unwrap();
    let fan = format!(
        "fan:{}",
        card["details"]["fans"][0]["label"].as_str().unwrap()
    );
    let print = bed_when(&w.app, &id, |g| {
        g["job_started"].is_i64() && g["stats"]["now"] == 60.0
    })
    .await;
    assert_eq!(print["from"], print["job_started"]);
    single_reading(&print, 60.0, Some(65.0));
    for (range, hours) in [("6h", 6), ("24h", 24), ("48h", 48), ("7d", 168)] {
        let bed = graph(&w.app, &id, "bed", range).await;
        assert_eq!(
            bed["to"].as_i64().unwrap() - bed["from"].as_i64().unwrap(),
            hours * 3600
        );
        assert_eq!(bed["job_started"], print["job_started"]);
        assert_eq!(bed["gaps"], json!([]));
        assert_eq!(bed.get("resolution_seconds"), Some(&Value::Null));
        single_reading(&bed, 60.0, Some(65.0));
    }
    for (key, value, target) in [
        (nozzle, 210.0, Some(215.0)),
        ("chamber", 32.0, None),
        (fan.as_str(), 80.0, None),
    ] {
        single_reading(&graph(&w.app, &id, key, "24h").await, value, target);
    }
    // A falling value distinguishes the latest reading from the maximum.
    printer.send(Some(("printing", 54.0))).unwrap();
    let cooler = bed_when(&w.app, &id, |g| g["stats"]["now"] == 54.0).await;
    assert_eq!(
        cooler["stats"],
        json!({"now":54.0, "avg":57.0, "min":54.0, "max":60.0})
    );
    assert_eq!(samples(&w.db, &id).await, 0);
}

#[tokio::test]
async fn a_failed_poll_breaks_the_line_without_ending_the_print_or_averaging_in_zero() {
    let w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    let running = bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    printer.send(None).unwrap();
    let down = bed_when(&w.app, &id, |g| gap(g, "outage").is_some()).await;
    assert_eq!(down["job_started"], running["job_started"]);
    assert_eq!(
        points(&down).last().unwrap().get("value"),
        Some(&Value::Null)
    );
    printer.send(Some(("printing", 64.0))).unwrap();
    let recovered = bed_when(&w.app, &id, |g| g["stats"]["now"] == 64.0).await;
    assert_eq!(recovered["job_started"], running["job_started"]);
    interrupted(&recovered, "outage");
}

async fn settings(request: reqwest::RequestBuilder) -> Value {
    let reply = request.send().await.unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
    reply.json().await.unwrap()
}

#[tokio::test]
async fn capture_distinguishes_saved_printer_sensors_without_disclosing_connection_or_poll_data() {
    let db = common::database().await;
    let storage = workshop::Storage::new(&db).await;
    let app = storage.serve_with_capture(&db).await;
    let client = common::client();
    let capture = format!("{}/api/settings/capture", app.url);
    let (id, _printer) = printing(&app).await;
    // Fleet publication can precede the independently committed poll.
    super::until(async || {
        settings(client.get(&capture)).await["channels"]
            .as_array()
            .unwrap()
            .len()
            == 4
    })
    .await;
    let view = settings(client.get(&capture)).await;
    let mut draft = view["edit"].clone();
    draft["workshop"] = json!([{"phase":"print","purpose":"history","sampling":"full"}]);
    let preview = settings(client.post(format!("{capture}/preview")).json(&draft)).await;
    for response in [&view, &preview] {
        let names = response["display"].as_array().unwrap();
        assert_eq!(names.len(), 4);
        for (sensor, reading) in [
            ("bed", "Bed"),
            ("moonraker:extruder", "Nozzle T1"),
            ("chamber", "Chamber"),
            ("moonraker:fan", "Part fan"),
        ] {
            let channel_id = Uuid::new_v5(
                &Uuid::NAMESPACE_URL,
                format!("prism3d:printers:{sensor}").as_bytes(),
            );
            let find = |row: &&Value| row["series"]["channel"] == json!(channel_id);
            let channel = view["channels"]
                .as_array()
                .unwrap()
                .iter()
                .find(find)
                .unwrap();
            assert_eq!(channel["series"]["device"]["device"], id);
            assert_eq!(channel["bindings"][0]["resource"], json!({"machine":id}));
            assert_eq!(
                names.iter().find(find).unwrap(),
                &json!({
                    "series":channel["series"], "device":"Voron", "reading":reading,
                    "bindings":[{"binding":channel["bindings"][0], "name":"Voron", "rules":[]}]
                })
            );
        }
    }
}

#[tokio::test]
async fn disabling_paused_capture_keeps_live_updates_and_the_print_recording_threshold() {
    let db = common::database().await;
    let storage = workshop::Storage::new(&db).await;
    let app = storage.serve_with_capture(&db).await;
    let client = common::client();
    let policy = format!("{}/api/printers/recording-policy", app.url);
    let mut choice = settings(client.get(&policy)).await;
    choice["threshold"] = json!("acceptance");
    let saved = settings(client.put(&policy).json(&choice)).await;
    assert_eq!(saved["threshold"], "acceptance");

    let capture = format!("{}/api/settings/capture", app.url);
    let mut draft = settings(client.get(&capture)).await["edit"].clone();
    draft["workshop"] = json!([
        {"phase":"print","purpose":"history","sampling":"on_change"},
        {"phase":"pause","purpose":"history","sampling":"on_change"}
    ]);
    let initial = settings(client.put(&capture).json(&draft)).await;
    draft["revision"] = initial["revision"].clone();
    draft["workshop"][1]["sampling"] = json!("off");
    let preview = settings(client.post(format!("{capture}/preview")).json(&draft)).await;
    assert_eq!(preview["revision"], draft["revision"]);
    let applied = settings(client.put(&capture).json(&draft)).await;
    assert_ne!(applied["revision"], initial["revision"]);
    assert_eq!(settings(client.get(&policy)).await, saved);

    // This printer reports no flow. Only acceptance can qualify an open job.
    let (id, printer) = printing(&app).await;
    bed_when(&app, &id, |g| g["stats"]["now"] == 60.0).await;
    let thresholds: Vec<String> = crate::machines_sql!(
        &db.pool,
        sqlx::query_scalar(
            "select cast(recording_threshold as text) from recorded_prints where printer_id=$1"
        )
        .bind(Uuid::parse_str(&id).unwrap()),
        fetch_all
    )
    .unwrap();
    assert_eq!(thresholds, ["acceptance"]);
    // Moonraker reads job state and heaters separately. Enter Pause before
    // changing the heater, and leave the last paused value in place at resume.
    printer.send(Some(("paused", 60.0))).unwrap();
    common::listed_when(&app, WAIT, |p| p["job_state"] == "paused").await;
    for bed in [99.0, 64.0] {
        printer.send(Some(("paused", bed))).unwrap();
        common::listed_when(&app, WAIT, |p| p["bed_temp"] == bed).await;
    }
    printer.send(Some(("printing", 64.0))).unwrap();
    let resumed = bed_when(&app, &id, |g| g["stats"]["now"] == 64.0).await;
    interrupted(&resumed, "not_captured");
}

#[tokio::test]
async fn startup_resumes_the_open_job_and_its_graph_without_reading_or_pruning_legacy_samples() {
    let mut w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    let machine = Uuid::parse_str(&id).unwrap();
    w.app.state.printer.sessions().stop(machine);
    // No filament has flowed. Capture does not qualify this attempt as a
    // recorded print. Give it a start earlier than Moonraker's ten minutes.
    let start = (Utc::now() - TimeDelta::hours(1)).timestamp();
    let changed = crate::machines_sql!(
        &w.db.pool,
        |timestamp| sqlx::query(
            "update jobs set started_at=$2 where printer_id=$1 and ended_at is null
             and recording_threshold='first_flow' and recorded_at is null",
        )
        .bind(machine)
        .bind(timestamp(
            chrono::DateTime::from_timestamp(start, 0).unwrap()
        )),
        execute
    )
    .unwrap();
    assert_eq!(changed, 1);
    sample_from(&w.db, &id, TimeDelta::minutes(30), 23.0).await;
    sample_from(&w.db, &id, TimeDelta::days(8), 40.0).await;
    printer.send(Some(("printing", 64.0))).unwrap();

    w.restart().await;
    common::listed_when(&w.app, WAIT, |p| p["bed_temp"] == 64.0).await;
    let resumed = bed_when(&w.app, &id, |g| g["stats"]["now"] == 64.0).await;
    assert_eq!(resumed["job_started"], start);
    assert_eq!(resumed["from"], start);
    interrupted(&resumed, "unknown");
    assert_eq!(samples(&w.db, &id).await, 2);
    assert!(has(&w.db, &id, 23.0).await);
    assert!(has(&w.db, &id, 40.0).await);
}

/// The only fan comes from this session. Use the committed series and the
/// actual saved revision, not knowledge of how Machines generates channel IDs.
async fn printing_with_fan(w: &Workshop) -> (String, BindingScope) {
    let mut committed = w.owner.subscribe();
    let from = Utc::now();
    let (id, _printer) = printing(&w.app).await;
    let fan = tokio::time::timeout(WAIT, async {
        loop {
            let series = committed.recv().await.unwrap();
            if series.capability == Capability::FanSpeed {
                break series;
            }
        }
    })
    .await
    .expect("a committed fan reading");
    let machine = Uuid::parse_str(&id).unwrap();
    let revision: Uuid = crate::machines_sql!(
        &w.db.pool,
        sqlx::query_scalar("select connection_revision from printers where id=$1").bind(machine),
        fetch_one
    )
    .unwrap();
    let scope = BindingScope {
        resource: Resource::Machine(machine.into()),
        revision: revision.into(),
        series: fan,
        from,
        until: None,
    };
    (id, scope)
}

#[tokio::test]
async fn expiring_one_observations_series_only_removes_that_graph_from_the_panel() {
    let w = Workshop::new().await;
    let (id, fan) = printing_with_fan(&w).await;
    let before = graph(&w.app, &id, "fan:Part", "6h").await;
    let at = single_reading(&before, 80.0, None);
    w.owner
        .expire_graph(fan.into(), GraphExpiry::Before(Utc::now()))
        .await
        .unwrap();

    let expired = graph(&w.app, &id, "fan:Part", "6h").await;
    assert_eq!(expired.get("stats"), Some(&Value::Null));
    assert!(points(&expired).iter().all(|p| p["value"].is_null()));
    let span = gap(&expired, "expired").unwrap();
    assert!(span["from"].as_i64().unwrap() <= at && at <= span["to"].as_i64().unwrap());
    single_reading(&graph(&w.app, &id, "bed", "6h").await, 60.0, Some(65.0));
}

#[tokio::test]
async fn a_replacement_with_the_same_filename_cannot_inherit_the_old_printers_graph() {
    let w = Workshop::new().await;
    let (id, _printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    let card = common::listed_when(&w.app, WAIT, |p| p["model"]["id"].is_string()).await;
    let other = common::serve_fake(moonraker_reporting(|| Some(("printing", 42.0)))).await;
    let url = format!("{}/api/printers/{id}", w.app.url);
    let edited = common::client()
        .post(url)
        .json(&json!({"name": "Voron", "model": card["model"]["id"], "address": other}))
        .send()
        .await
        .unwrap();
    assert_eq!(edited.status(), StatusCode::NO_CONTENT);
    common::listed_when(&w.app, WAIT, |p| p["bed_temp"] == 42.0).await;
    // A live status is not an acknowledgement of the prior graph's
    // retirement. Wait for the new generation's first accepted sample.
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 42.0).await;
    single_reading(&graph(&w.app, &id, "bed", "7d").await, 42.0, Some(65.0));
}

#[tokio::test]
async fn removal_closes_the_panel_and_clears_the_registered_graph_in_observations() {
    let w = Workshop::new().await;
    let (id, fan) = printing_with_fan(&w).await;
    // An HTTP 404 alone would pass even if only the Machines session stopped.
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = w.owner.reader(access);
    let grant = issuer.issue(fan, ReadPurpose::History).unwrap();
    let before = reader.latest(&grant).await.unwrap().observation.unwrap();
    assert_eq!(before.series, fan.series);
    let mut retired = w.owner.subscribe_expiry();
    let url = format!("{}/api/printers/{id}", w.app.url);
    let removed = common::client().delete(url).send().await.unwrap();
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        history(&w.app, &id, "series=bed&range=7d").await.status(),
        StatusCode::NOT_FOUND
    );
    tokio::time::timeout(WAIT, async {
        while retired.recv().await.unwrap() != fan.into() {}
    })
    .await
    .expect("the owner cleared this exact fan binding");
    assert_eq!(reader.latest(&grant).await.unwrap().observation, None);
}

#[tokio::test]
async fn only_current_workshop_readers_get_sampled_and_can_refetch_the_graph() {
    let w = Workshop::new().await;
    let host = &w.db.host_pool;
    let provider = common::test_provider().id;
    let user = common::session_cookie(host, provider).await;
    let mut watching = Stream::open_with_cookie(&w.app, Some(&user)).await;
    let profile = common::add_profile(host, "Former observer").await;
    let cookie = common::profile_cookie(host, provider, profile).await;
    let revoked = Stream::open_with_cookie(&w.app, Some(&cookie)).await;
    sqlx::query("update profiles set suspended=true, access_version=access_version+1 where id=$1")
        .bind(profile)
        .execute(host)
        .await
        .unwrap();

    let (id, _printer) = printing(&w.app).await;
    let notice = watching.next_where("sampled", |_| true).await;
    assert_eq!(notice, json!({"ids": [id]}));
    let url = format!(
        "{}/api/printers/{id}/history?series=bed&range=6h",
        w.app.url
    );
    let read = |cookie: &str| common::client().get(&url).header("cookie", cookie).send();
    let response = read(&user).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    single_reading(&response.json().await.unwrap(), 60.0, Some(65.0));
    for session in ["unrelated=1", cookie.as_str()] {
        let denied = read(session).await.unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert!(denied.bytes().await.unwrap().is_empty());
    }
    tokio::time::timeout(
        Duration::from_secs(5),
        revoked.until_closed(|event| {
            assert!(
                event.get("ids").is_none(),
                "disclosed after revocation: {event}"
            );
        }),
    )
    .await
    .expect("revocation closes the reader before the periodic check");
}

#[tokio::test]
async fn unavailable_observations_neither_serves_nor_records_a_machines_fallback() {
    let w = Workshop::new().await;
    let (id, printer) = printing(&w.app).await;
    bed_when(&w.app, &id, |g| g["stats"]["now"] == 60.0).await;
    sample_from(&w.db, &id, TimeDelta::hours(1), 23.0).await;
    w.change_journal("alter table observations rename to offline")
        .await;
    printer.send(Some(("printing", 99.0))).unwrap();
    common::listed_when(&w.app, WAIT, |p| p["bed_temp"] == 99.0).await;
    let failed = history(&w.app, &id, "series=bed&range=6h").await;
    assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(samples(&w.db, &id).await, 1);
    assert!(has(&w.db, &id, 23.0).await);

    w.change_journal("alter table offline rename to observations")
        .await;
    printer.send(Some(("printing", 64.0))).unwrap();
    let restored = bed_when(&w.app, &id, |g| g["stats"]["now"] == 64.0).await;
    assert_eq!(restored["stats"]["min"], 60.0);
    assert_eq!(samples(&w.db, &id).await, 1);
}
