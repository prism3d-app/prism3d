//! External starts: only the printer reports the attempt. Check the public
//! selectors against the committed job and sensor IDs, not another selector.

use chrono::{DateTime, Utc};
use reqwest::{RequestBuilder, StatusCode};
use serde_json::{Value, json};
use tokio::sync::watch;
use uuid::Uuid;

use self::Opening::{Provisional, Recorded};
use super::{
    Workshop, add,
    archives::{Report, printer, wait},
    common, settings,
};

const PAGE: &str = "/api/printers/prints?limit=1";

async fn policy(w: &Workshop, threshold: &str) {
    let url = format!("{}/api/printers/recording-policy", w.app.url);
    let client = common::client();
    let mut choice = settings(client.get(&url)).await;
    choice["threshold"] = json!(threshold);
    let saved = settings(client.put(url).json(&choice)).await;
    assert_eq!(saved["threshold"], threshold);
}

async fn private(request: RequestBuilder) -> Value {
    let response = request.send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK, "{}", response.url());
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    response.json().await.unwrap()
}

async fn read(w: &Workshop, path: &str) -> Value {
    private(common::client().get(format!("{}{path}", w.app.url))).await
}

async fn absent(w: &Workshop, path: &str) {
    let response = reqwest::get(format!("{}{path}", w.app.url)).await.unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    assert_eq!(response.headers()["cache-control"], "private, no-store");
}

fn summary(print: &Value) -> Value {
    let mut item = print.clone();
    item.as_object_mut().unwrap().remove("channels").unwrap();
    item
}

fn only(print: &Value) -> Value {
    json!({"prints":[summary(print)], "next":null})
}

fn instant(value: &Value) -> DateTime<Utc> {
    value.as_str().unwrap().parse().unwrap()
}

fn assert_end(mut expected: Value, closed: &Value, outcome: &str) {
    assert!(instant(&closed["ended_at"]) > instant(&expected["started_at"]));
    expected["ended_at"] = closed["ended_at"].clone();
    expected["outcome"] = json!(outcome);
    assert_eq!(*closed, expected);
}

enum Opening {
    Provisional(&'static str),
    Recorded(&'static str),
}

struct Printer {
    id: Uuid,
    bed: Uuid,
    device: watch::Sender<Report>,
}

impl Printer {
    async fn connect(w: &Workshop) -> Self {
        let (device, report) = watch::channel(("standby", 0.0, 25.0));
        let address = common::serve_fake(printer(report)).await;
        let id = Uuid::parse_str(&add(&w.app, &address).await).unwrap();
        // An idle poll must establish the sole channel before the job opens.
        let bed = wait(async || {
            crate::machines_sql!(
                &w.db.pool,
                sqlx::query_scalar(
                    "select channel from printer_history_bindings where printer_id=$1"
                )
                .bind(id),
                fetch_optional
            )
            .unwrap()
        })
        .await;
        Self { id, bed, device }
    }

    fn current(&self) -> String {
        format!("/api/printers/{}/prints/current", self.id)
    }

    fn exact(&self, print: &Value) -> String {
        let job = print["job_id"].as_str().unwrap();
        format!("/api/printers/{}/prints/{job}", self.id)
    }

    async fn start(&self, w: &Workshop, flow: f64, expected: Opening) -> Value {
        self.device.send(("printing", flow, 42.0)).unwrap();
        let (job, start): (Uuid, DateTime<Utc>) = wait(async || {
            crate::machines_sql!(
                &w.db.pool,
                sqlx::query_as(
                    "select id, started_at from jobs where printer_id=$1 and ended_at is null"
                )
                .bind(self.id),
                fetch_optional
            )
            .unwrap()
        })
        .await;
        let print = read(w, &self.current()).await;
        let (threshold, recorded) = match expected {
            Provisional(threshold) => (threshold, false),
            Recorded(threshold) => (threshold, true),
        };
        assert_eq!(instant(&print["started_at"]), start);
        assert_eq!(
            print,
            json!({
                "job_id":job, "printer_id":self.id, "printer_name":"Voron", "name":"same.gcode",
                "threshold":threshold, "recorded":recorded,
                "recorded_at":recorded.then_some(&print["started_at"]),
                "started_at":print["started_at"], "ended_at":null, "outcome":null,
                "channels":[{"id":self.bed, "capability":"temperature", "label":"Bed"}]
            })
        );
        print
    }

    async fn end(&self, w: &Workshop, state: &'static str) {
        self.device.send_modify(|report| report.0 = state);
        let url = format!("{}{}", w.app.url, self.current());
        wait(async || match reqwest::get(&url).await.unwrap().status() {
            StatusCode::OK => None,
            StatusCode::NOT_FOUND => Some(()),
            status => panic!("unexpected current print status: {status}"),
        })
        .await;
    }
}

#[tokio::test]
async fn print_readings_on_guest_and_admin_cards_advertise_routes_not_a_job() {
    let w = Workshop::new().await;
    let mut guest = w.app.clone();
    guest.url = format!("http://{}", common::serve_fake(w.app.router()).await);
    let mut admin = common::sse::Stream::open(&w.app).await;
    let mut stream = common::sse::Stream::open(&guest).await;
    let p = Printer::connect(&w).await;
    let printer = |card: &Value| card["id"] == json!(p.id);
    let changed = stream.next_where("printer", printer).await;
    let listed = private(common::client().get(format!("{}/api/printers", guest.url))).await;
    let full = read(&w, "/api/printers").await;
    let update = admin.next_where("printer", printer).await;
    for card in [&listed[0], &changed, &full[0], &update] {
        assert_eq!(card["id"], json!(p.id));
        assert_eq!(card.get("print_readings"), Some(&json!(true)));
        assert_eq!(card.get("job_id"), None);
    }
    assert_eq!(listed[0]["address"], "");
    assert_eq!(changed["address"], "");
    absent(&w, &format!("{}?series=bed", p.current())).await;

    p.start(&w, 0.0, Provisional("first_flow")).await;
    let active = stream
        .next_where("printer", |card| card["job_state"] == "printing")
        .await;
    assert_eq!(active["print_readings"], true);
    assert_eq!(active.get("job_id"), None);
}

#[tokio::test]
async fn without_observations_even_a_printing_card_never_advertises_print_readings() {
    let (_db, app) = common::serve_with_database().await;
    let mut stream = common::sse::Stream::open(&app).await;
    let (id, _printer) = super::printing(&app).await;
    let changed = stream
        .next_where("printer", |card| card["job_state"] == "printing")
        .await;
    let listed = private(common::client().get(format!("{}/api/printers", app.url))).await;
    for card in [&listed[0], &changed] {
        assert_eq!(card["id"], id);
        assert_eq!(card.get("print_readings"), None);
    }
    let url = format!("{}/api/printers/{id}/prints/current?series=bed", app.url);
    assert_eq!(
        reqwest::get(url).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn only_the_exact_browser_key_prefers_a_channel_without_exposing_keys_or_filtering() {
    let w = Workshop::new().await;
    let (id, fan) = super::printing_with_fan(&w).await;
    let path = format!("/api/printers/{id}/prints/current");
    let mut print = read(&w, &path).await;
    let channels = print["channels"].as_array().unwrap();
    assert_eq!(channels.len(), 4);
    assert_eq!(print.get("preferred"), None);
    let fan_id = Uuid::from(fan.series.channel);
    assert_eq!(
        channels.iter().find(|c| c["id"] == json!(fan_id)).unwrap(),
        &json!({"id":fan_id, "capability":"fan_speed", "label":"Part fan"})
    );
    print["preferred"] = json!({"id":fan_id, "capability":"fan_speed"});
    assert_eq!(read(&w, &format!("{path}?series=fan%3APart")).await, print);
    print["preferred"] = Value::Null;
    for key in ["Part fan", "fan:part", "fan:Part ", "Bed", ""] {
        let query = format!("{path}?series={}", urlencoding::encode(key));
        assert_eq!(read(&w, &query).await, print, "{key}");
    }
}

#[tokio::test]
async fn a_late_binding_cannot_be_preferred_or_leave_an_ambiguous_key_selectable() {
    let w = Workshop::new().await;
    let p = Printer::connect(&w).await;
    let mut print = p.start(&w, 0.0, Provisional("first_flow")).await;
    let late = instant(&print["started_at"]).timestamp() + 1;
    for key in ["chamber", "bed"] {
        crate::machines_sql!(
            &w.db.pool,
            sqlx::query(
                "insert into printer_history_bindings
                 (printer_id,connection_revision,capability,channel,browser_key,first_seconds,first_nanos)
                 select printer_id,connection_revision,'temperature',$2,$3,$4,0
                 from printer_history_bindings where channel=$1"
            )
            .bind(p.bed)
            .bind(Uuid::new_v4())
            .bind(key)
            .bind(late),
            execute
        )
        .unwrap();
    }
    print["channels"] = json!([]);
    print["preferred"] = Value::Null;
    for key in ["chamber", "bed"] {
        assert_eq!(
            read(&w, &format!("{}?series={key}", p.current())).await,
            print
        );
    }
}

#[tokio::test]
async fn concurrent_same_file_prints_keep_their_opening_policy_and_page_by_qualification() {
    let w = Workshop::new().await;
    let first = Printer::connect(&w).await;
    let mut warm = first.start(&w, 0.0, Provisional("first_flow")).await;
    absent(&w, &first.exact(&warm)).await;
    assert_eq!(read(&w, PAGE).await, json!({"prints":[], "next":null}));

    policy(&w, "acceptance").await;
    let second = Printer::connect(&w).await;
    let accepted = second.start(&w, 0.0, Recorded("acceptance")).await;
    assert_ne!(accepted["job_id"], warm["job_id"]);
    assert_eq!(read(&w, &first.current()).await, warm);
    assert_eq!(read(&w, &second.exact(&accepted)).await, accepted);
    assert_eq!(read(&w, PAGE).await, only(&accepted));

    // The earlier start qualifies last. Neither the filename nor the printer
    // caption distinguishes these two open jobs.
    first.device.send(("printing", 1.0, 63.5)).unwrap();
    let hot = wait(async || {
        let current = read(&w, &first.current()).await;
        (current["recorded"] == true).then_some(current)
    })
    .await;
    assert!(instant(&hot["recorded_at"]) > instant(&warm["started_at"]));
    warm["recorded"] = json!(true);
    warm["recorded_at"] = hot["recorded_at"].clone();
    assert_eq!(hot, warm);
    assert_eq!(read(&w, &first.exact(&hot)).await, hot);
    absent(&w, &second.exact(&hot)).await;
    absent(&w, &first.exact(&accepted)).await;

    let page = read(&w, PAGE).await;
    assert_eq!(page["prints"], json!([summary(&hot)]));
    let next = urlencoding::encode(page["next"].as_str().unwrap());
    let older = read(&w, &format!("{PAGE}&before={next}")).await;
    assert_eq!(older, only(&accepted));

    first.end(&w, "cancelled").await;
    let stopped = read(&w, &first.exact(&hot)).await;
    assert_end(hot, &stopped, "interrupted");
    assert_eq!(read(&w, &second.current()).await, accepted);
}

#[tokio::test]
async fn cancellation_before_flow_never_selects_the_later_successful_reprint() {
    let w = Workshop::new().await;
    let p = Printer::connect(&w).await;
    absent(&w, &p.current()).await;
    let cancelled = p.start(&w, 0.0, Provisional("first_flow")).await;
    p.end(&w, "cancelled").await;
    policy(&w, "completion").await;
    let mut retry = p.start(&w, 1.0, Provisional("completion")).await;
    assert_ne!(retry["job_id"], cancelled["job_id"]);
    absent(&w, &p.exact(&retry)).await;
    assert_eq!(read(&w, PAGE).await, json!({"prints":[], "next":null}));

    p.end(&w, "complete").await;
    let finished = read(&w, &p.exact(&retry)).await;
    retry["recorded"] = json!(true);
    retry["recorded_at"] = finished["ended_at"].clone();
    assert_end(retry, &finished, "succeeded");
    absent(&w, &p.exact(&cancelled)).await;
    assert_eq!(read(&w, PAGE).await, only(&finished));
}

#[tokio::test]
async fn failed_and_interrupted_jobs_remain_exact_selections_across_restart() {
    let mut w = Workshop::new().await;
    let p = Printer::connect(&w).await;
    let failed = p.start(&w, 1.0, Recorded("first_flow")).await;
    p.end(&w, "error").await;
    policy(&w, "acceptance").await;
    let next = p.start(&w, 0.0, Recorded("acceptance")).await;
    assert_ne!(next["job_id"], failed["job_id"]);
    let previous = read(&w, &p.exact(&failed)).await;
    assert!(instant(&previous["ended_at"]) <= instant(&next["started_at"]));
    assert_end(failed, &previous, "failed");

    w.app.state.printer.sessions().stop(p.id);
    p.device.send(("standby", 0.0, 25.0)).unwrap();
    w.restart().await;
    let interrupted = wait(async || {
        let exact = read(&w, &p.exact(&next)).await;
        exact["ended_at"].is_string().then_some(exact)
    })
    .await;
    assert_end(next, &interrupted, "interrupted");
    absent(&w, &p.current()).await;
    assert_eq!(read(&w, &p.exact(&previous)).await, previous);
    assert_eq!(
        read(&w, "/api/printers/prints?limit=2").await,
        json!({"prints":[summary(&interrupted), summary(&previous)], "next":null})
    );
}

#[tokio::test]
async fn all_selectors_admit_open_guests_and_current_readers_but_not_revoked_sessions() {
    let w = Workshop::new().await;
    policy(&w, "acceptance").await;
    let p = Printer::connect(&w).await;
    let print = p.start(&w, 0.0, Recorded("acceptance")).await;
    // The equipment listener supplies an Admin cookie by default.
    let address = common::serve_fake(w.app.router()).await;
    let host = &w.db.host_pool;
    let provider = common::test_provider().id;
    let profile = common::add_profile(host, "Reader").await;
    let member = common::profile_cookie(host, provider, profile).await;
    let admin = common::admin_cookie(host, provider).await;
    let mut preferred = print.clone();
    preferred["preferred"] = json!({"id":p.bed, "capability":"temperature"});
    let requests = [
        (p.current(), print.clone()),
        (format!("{}?series=bed", p.current()), preferred),
        (p.exact(&print), print.clone()),
        (PAGE.into(), only(&print)),
    ];
    let client = common::client();
    let get = |path: &str| client.get(format!("http://{address}{path}"));
    for (path, expected) in &requests {
        assert_eq!(private(get(path)).await, *expected);
    }
    let (name, _) = member.split_once('=').unwrap();
    let invalid = get(PAGE)
        .header("cookie", format!("{name}=invalid"))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), StatusCode::UNAUTHORIZED);
    sqlx::query("update sign_in_policy set required=true")
        .execute(host)
        .await
        .unwrap();
    for (path, expected) in &requests {
        let guest = get(path).send().await.unwrap();
        assert_eq!(guest.status(), StatusCode::UNAUTHORIZED, "{path}");
        for cookie in [&member, &admin] {
            assert_eq!(private(get(path).header("cookie", cookie)).await, *expected);
        }
    }
    sqlx::query("update profiles set suspended=true, access_version=access_version+1 where id=$1")
        .bind(profile)
        .execute(host)
        .await
        .unwrap();
    for (path, _) in &requests {
        let denied = get(path).header("cookie", &member).send().await.unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
}

#[tokio::test]
async fn a_history_page_requires_bounded_paging_and_never_accepts_file_filters() {
    let w = Workshop::new().await;
    let url = format!("{}/api/printers/prints", w.app.url);
    let client = common::client();
    assert_eq!(
        private(client.get(&url)).await,
        json!({"prints":[], "next":null})
    );
    for query in [
        "limit=0",
        "limit=51",
        "before=-1",
        "limit=1&limit=2",
        "filename=print.gcode",
        "series=bed",
    ] {
        let response = client.get(format!("{url}?{query}")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{query}");
    }
    let p = Printer::connect(&w).await;
    let print = p.start(&w, 1.0, Recorded("first_flow")).await;
    for path in [
        format!("{}?filename=other.gcode", p.current()),
        format!("{}?filename=other.gcode", p.exact(&print)),
        format!("{}?series=bed&filename=other.gcode", p.current()),
        format!("{}?series=bed&series=bed", p.current()),
        format!("{}?series=bed", p.exact(&print)),
    ] {
        let response = client
            .get(format!("{}{path}", w.app.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path}");
    }
}

#[tokio::test]
async fn a_replacement_connection_cannot_reopen_the_record_even_with_the_same_name() {
    let w = Workshop::new().await;
    let p = Printer::connect(&w).await;
    let first = p.start(&w, 1.0, Recorded("first_flow")).await;
    p.end(&w, "complete").await;
    let path = p.exact(&first);
    assert_end(first, &read(&w, &path).await, "succeeded");

    let card = common::listed_when(&w.app, super::WAIT, |p| p["model"]["id"].is_string()).await;
    let (_other, report) = watch::channel(("standby", 0.0, 25.0));
    let replacement = common::serve_fake(printer(report)).await;
    let edited = common::client()
        .post(format!("{}/api/printers/{}", w.app.url, p.id))
        .json(&json!({"name":"Voron", "model":card["model"]["id"], "address":replacement}))
        .send()
        .await
        .unwrap();
    assert_eq!(edited.status(), StatusCode::NO_CONTENT);
    absent(&w, &path).await;
    assert_eq!(read(&w, PAGE).await, json!({"prints":[], "next":null}));
}

#[tokio::test]
async fn missing_or_conflicting_openings_do_not_hide_a_different_verified_print() {
    let w = Workshop::new().await;
    let p = Printer::connect(&w).await;
    let first = p.start(&w, 1.0, Recorded("first_flow")).await;
    p.end(&w, "complete").await;
    let closed = read(&w, &p.exact(&first)).await;
    let second = p.start(&w, 1.0, Recorded("first_flow")).await;
    let job = Uuid::parse_str(second["job_id"].as_str().unwrap()).unwrap();
    crate::machines_sql!(
        &w.db.pool,
        sqlx::query(
            "insert into job_events (id, job_id, kind, occurred_at)
         select $1, id, 'started', started_at from jobs where id=$2"
        )
        .bind(Uuid::new_v4())
        .bind(job),
        execute
    )
    .unwrap();
    absent(&w, &p.current()).await;
    absent(&w, &p.exact(&second)).await;
    assert_eq!(read(&w, "/api/printers/prints").await, only(&closed));
    crate::machines_sql!(
        &w.db.pool,
        sqlx::query("delete from job_events where job_id=$1 and kind='started'").bind(job),
        execute
    )
    .unwrap();
    absent(&w, &p.current()).await;
    let page = read(&w, PAGE).await;
    assert_eq!(page["prints"], json!([]));
    let next = page["next"].as_str().unwrap();
    assert_eq!(
        read(&w, &format!("{PAGE}&before={next}")).await,
        only(&closed)
    );
}

#[tokio::test]
async fn an_empty_interval_cannot_be_selected_as_a_finished_print() {
    let w = Workshop::new().await;
    let p = Printer::connect(&w).await;
    let print = p.start(&w, 1.0, Recorded("first_flow")).await;
    p.end(&w, "complete").await;
    let path = p.exact(&print);
    assert_end(print, &read(&w, &path).await, "succeeded");
    crate::machines_sql!(
        &w.db.pool,
        sqlx::query("update jobs set ended_at=started_at"),
        execute
    )
    .unwrap();
    absent(&w, &path).await;
    assert_eq!(read(&w, PAGE).await, json!({"prints":[], "next":null}));
}
