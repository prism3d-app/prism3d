//! Test-only release composition. The wire peers never run product logic.

use super::*;
use axum::{extract::Query, routing::get};
use filament_service::{
    Settings, Sources,
    place_climate::{
        DetectorCapture, DetectorWindow, MonitorAdmission, PlaceDevices, PlaceReading,
    },
};
use prism3d_contracts::{
    filament::sensor_bindings_v1::SensorSource,
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{BindingEdit, Capability, DeviceError, Freshness, SwitchState, Target},
    },
    observations::dryer_inputs_v1::bind_dryer_reader,
};
use prism3d_host::{
    power::{Connection, DryerStatus, PowerMonitor, PowerRefresh, Refresh},
    tasmota::{Registration as MeterRegistration, Tasmota},
};
use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicI64},
    },
};

#[expect(
    dead_code,
    reason = "The shared Core peer also supplies other owner suites' fault and command scenarios"
)]
#[path = "../../../home-assistant/src/provider/tests/peer.rs"]
mod core;

// The shared Core peer's switch assertion is not used here: this scenario
// expects the underlying service-call log to be completely empty.
mod conformance {
    use super::*;

    pub(super) fn at(second: i64) -> DateTime<Utc> {
        super::at(second)
    }

    pub(super) fn target(_: Capability) -> Target {
        unreachable!("no equipment handoff")
    }
}

const MAC: &str = "02:00:00:00:00:01";
const PLACE: Uuid = id(80);
const SETTINGS_PATH: &str = "/api/filament/automatic-drying/ACT";
const GENERATION: Uuid = id(81);
const METER_SOURCE: Uuid = id(82);

#[derive(Default)]
struct PlugState {
    watts: Option<f64>,
    controls: Vec<String>,
}

async fn tasmota(
    State(state): State<Arc<Mutex<PlugState>>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let mut state = state.lock().unwrap();
    if query.get("cmnd").map(String::as_str) != Some("Status 0") {
        state.controls.extend(query.into_values());
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(watts) = state.watts else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    Json(json!({
        "StatusNET": {"Mac": MAC},
        "StatusSTS": {"POWER": "OFF"},
        "StatusSNS": {"ENERGY": {"Power": watts}}
    }))
    .into_response()
}

struct Plug {
    state: Arc<Mutex<PlugState>>,
    task: JoinHandle<std::io::Result<()>>,
}

impl Drop for Plug {
    fn drop(&mut self) {
        self.task.abort();
    }
}

enum Peer {
    Tasmota(Plug),
    HomeAssistant(core::Peer),
}

impl Peer {
    async fn plug(w: &Workshop) -> (Self, PowerRefresh, SensorSource) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = Arc::new(Mutex::new(PlugState {
            watts: Some(0.),
            ..PlugState::default()
        }));
        let router = Router::new()
            .route("/cm", get(tasmota))
            .with_state(state.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await });
        let clock = Clock(w.clock.clone());
        let meter = Tasmota::loopback_meter(
            MeterRegistration {
                version: SourceVersion {
                    source: METER_SOURCE.into(),
                    revision: id(83).into(),
                },
                generation: GENERATION.into(),
                device: id(84).into(),
                channel: id(85).into(),
                enrolled: Default::default(),
            },
            port,
            MAC,
            Arc::new(move || clock.now()),
        )
        .await;
        let (refresh, _) = PowerRefresh::tasmota(meter, Arc::new(w.identity.clone()));
        (
            Self::Tasmota(Plug { state, task }),
            refresh,
            SensorSource {
                id: METER_SOURCE.into(),
                generation: GENERATION.into(),
            },
        )
    }

    async fn core(release: &Release) -> (Self, PowerRefresh, SensorSource) {
        let peer = core::Peer::start(Capability::Power, "/api/websocket").await;
        peer.change(|state| {
            state.states[0]["last_reported"] = json!(at(0).to_rfc3339());
        });
        let w = &release.site.workshop;
        let input = json!({"url":peer.address,"token":"fixture"});
        let response = request(
            &release.settings,
            w,
            "/api/settings/home-assistant",
            Some(input),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let clock = Clock(w.clock.clone());
        let (refresh, _) = PowerRefresh::home_assistant(
            w.identity
                .home_assistant_devices(GENERATION.into())
                .with_fixture_clock(Arc::new(move || clock.now())),
        );
        // Read the source identity from discovery, not the settings response
        // or provider URL. The actual binding still needs Admin admission.
        let places = place_devices(w, &refresh);
        let target = only_meter(&places, w).await;
        let source = SensorSource {
            id: Uuid::from(target.endpoint.source).into(),
            generation: target.endpoint.generation,
        };
        (Self::HomeAssistant(peer), refresh, source)
    }

    fn report(&self, second: i64, watts: Option<f64>) {
        match self {
            Self::Tasmota(plug) => plug.state.lock().unwrap().watts = watts,
            Self::HomeAssistant(peer) => peer.change(|state| {
                state.fault = if let Some(watts) = watts {
                    state.states[0]["state"] = json!((watts / 1000.).to_string());
                    state.states[0]["last_reported"] = json!(at(second).to_rfc3339());
                    core::Fault::Healthy
                } else {
                    core::Fault::Disconnect
                };
            }),
        }
    }

    fn assert_no_controls(&self) {
        match self {
            Self::Tasmota(plug) => {
                assert_eq!(plug.state.lock().unwrap().controls, Vec::<String>::new())
            }
            Self::HomeAssistant(peer) => {
                peer.change(|core| assert_eq!(core.sent, Vec::<Value>::new()))
            }
        }
    }
}

fn place_devices(w: &Workshop, refresh: &PowerRefresh) -> PlaceDevices {
    PlaceDevices::local(
        w.inventory.clone(),
        filament_service::Mode::Standalone,
        |bindings| refresh.filament(bindings),
    )
    .unwrap()
}

async fn only_meter(devices: &PlaceDevices, w: &Workshop) -> Target {
    let targets = devices.discover(&w.admin).await.unwrap().unwrap();
    let [target] = targets.as_slice() else {
        panic!("expected one discovered meter, got {targets:?}");
    };
    assert_eq!(target.endpoint.channel.capability, Capability::Power);
    *target
}

async fn inventory(
    release: &Release,
    refresh: &PowerRefresh,
    source: SensorSource,
) -> (Sources, Router, PlaceDevices) {
    let w = &release.site.workshop;
    w.observations
        .activate(source.id, None, source.generation)
        .await
        .unwrap();
    let (sources, router) = mount_ordered(w, source).await;
    seed!(
        &w.inventory,
        sqlx::query(
            "insert into places (id,code,kind,name) values ($1,'ACT','dryer','Fixture dryer')"
        )
        .bind(PLACE)
    );
    let devices = place_devices(w, refresh);
    let target = only_meter(&devices, w).await;
    assert_eq!(Uuid::from(target.endpoint.source), Uuid::from(source.id));
    let binding = devices
        .edit(
            &w.admin,
            BindingEdit {
                resource: m::Resource::Place(PLACE.into()),
                capability: Capability::Power,
                expected: None,
                selection: Some(target),
            },
        )
        .await
        .unwrap()
        .opened
        .unwrap();
    assert_eq!(binding.endpoint, target.endpoint);
    let response = request(
        &router,
        w,
        SETTINGS_PATH,
        Some(json!({
            "start_watts":40, "standby_watts":3, "start_seconds":10, "stop_seconds":20
        })),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    prepare_trace_inventory(w, binding.revision).await;
    (sources, router, devices)
}

async fn prepare_trace_inventory(w: &Workshop, revision: m::BindingRevision) {
    // Setup routes use the owner clock. Move only the setup bounds before
    // the deterministic trace; no session or observation is inserted here.
    assert_eq!(
        seed!(&w.inventory, sqlx::query(
        "update place_channels set assigned_at='2025-01-01T00:00:00.000000Z' where revision=$1"
    ).bind(Uuid::from(revision))),
        1
    );
    assert_eq!(
        seed!(&w.inventory, sqlx::query(
        "update dryer_settings set enabled_at='2025-01-01T00:00:00.000000Z' where place_id=$1"
    ).bind(PLACE)),
        1
    );
    assert_eq!(
        seed!(
            &w.inventory,
            sqlx::query(
                "insert into spools (id,place_id,code,starting_weight_grams,remaining_weight_grams,bought_as)
                 values ($1,$2,'A2222',1000,750,'spool')"
            )
            .bind(id(87))
            .bind(PLACE)
        ),
        1
    );
    assert_eq!(
        seed!(
            &w.inventory,
            sqlx::query(
                "update dryer_visits set arrived_at='2025-01-01T00:00:00.000000Z' where place_id=$1"
            )
            .bind(PLACE)
        ),
        1
    );
}

async fn mount_ordered(w: &Workshop, source: SensorSource) -> (Sources, Router) {
    let interrupted = Arc::new(AtomicBool::new(false));
    let read = interrupted.clone();
    let capture = DetectorCapture::new(
        move |_| DetectorWindow {
            power: Sampling::Full,
            energy: None,
            interrupted: read.load(Ordering::SeqCst),
            guard: Box::new(()),
        },
        move |stopped| {
            assert_eq!(stopped, source);
            interrupted.store(true, Ordering::SeqCst);
        },
    );
    let (issuer, access) = bind_dryer_reader(id(86).into());
    let clock = Clock(w.clock.clone());
    let sources = Sources::ordered(
        &w.inventory,
        issuer,
        Arc::new(w.observations.dryer_reader(access)),
        capture,
        move || clock.now(),
    )
    .await
    .unwrap();
    let settings = Settings {
        mode: filament_service::Mode::Standalone,
        database: match &w.servers {
            Some([inventory, _, _]) => DatabaseConfig::Postgres(inventory.url.clone()),
            None => DatabaseConfig::Sqlite(w.files.path().join("inventory.db")),
        },
        public_url: w.people.public_url.clone(),
        bind: "127.0.0.1:0".parse().unwrap(),
        catalog: test_support::catalog().to_path_buf(),
        web_root: w.files.path().into(),
        tailscale_api: "http://127.0.0.1:9".into(),
    };
    let router = sources
        .mount_ordered(&settings, MonitorAdmission::Standalone(w.people.clone()))
        .await
        .unwrap();
    (sources, router)
}

type Reports = tokio::sync::watch::Receiver<Option<Refresh>>;

async fn settled(reports: &mut Reports, expected: Result<Connection, DeviceError>) {
    let report = timeout(
        WAIT,
        reports.wait_for(|report| {
            report
                .as_ref()
                .is_some_and(|report| report.dryers != Some(DryerStatus::Pending))
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let report = report.as_ref().unwrap();
    assert_eq!(report.status, expected);
    assert_eq!(report.dryers, Some(DryerStatus::Idle));
}

struct Trace<'a> {
    peer: &'a Peer,
    monitor: &'a PowerMonitor,
    reports: Reports,
    clock: &'a AtomicI64,
}

impl Trace<'_> {
    async fn publish(&mut self, second: i64, watts: Option<f64>) {
        self.peer.report(second, watts);
        self.clock.store(second, Ordering::SeqCst);
        self.monitor.changed();
        // Wait for a *new* publication before testing its status.
        timeout(WAIT, self.reports.changed())
            .await
            .unwrap()
            .unwrap();
        let expected = watts.map_or(Err(DeviceError::Unavailable), |_| Ok(Connection::Connected));
        settled(&mut self.reports, expected).await;
    }

    async fn interrupted(
        &mut self,
        router: &Router,
        devices: &PlaceDevices,
        w: &Workshop,
    ) -> Value {
        settled(&mut self.reports, Ok(Connection::Connected)).await;
        for second in [10, 20] {
            self.publish(second, Some(60.)).await;
        }
        verify_live_binding(devices, &w.other).await;
        self.publish(30, None).await;
        let sessions = read_sessions(router, w, 1, "review").await;
        assert_eq!(sessions[0]["reason"], "interrupted");
        assert_eq!(sessions[0]["ended_at"], Value::Null);
        sessions.into_iter().next().unwrap()
    }

    async fn recover(&mut self) {
        // Reconnection alone is not standby. Observe a full standby interval
        // before starting a separate run.
        for (second, watts) in [
            (40, 1.),
            (60, 1.),
            (70, 65.),
            (80, 65.),
            (100, 1.),
            (120, 1.),
        ] {
            self.publish(second, Some(watts)).await;
        }
    }
}

async fn verify_live_binding(devices: &PlaceDevices, caller: &Caller) {
    let live = devices
        .current(caller, PLACE.into(), Capability::Power)
        .await
        .unwrap();
    let PlaceReading::Observed {
        at: observed,
        unit: m::Unit::Watts,
        reading:
            m::Reading::Available {
                value,
                quality: m::Quality::Measured,
                ..
            },
        freshness: Freshness::Fresh,
    } = live
    else {
        panic!("expected fresh watts from the bound meter, got {live:?}");
    };
    assert_eq!((observed, value.get()), (at(20), 60.));
}

async fn read_sessions(
    router: &Router,
    w: &Workshop,
    count: usize,
    expected_status: &str,
) -> Vec<Value> {
    timeout(WAIT, async {
        let mut poll = tokio::time::interval(Duration::from_millis(25));
        loop {
            poll.tick().await;
            let response = request(router, w, SETTINGS_PATH, None).await;
            assert_eq!(response.status(), StatusCode::OK);
            let body = to_bytes(response.into_body(), 8192).await.unwrap();
            let result: Value = serde_json::from_slice(&body).unwrap();
            let sessions = result["sessions"].as_array().unwrap();
            if sessions.len() == count && sessions[0]["status"] == expected_status {
                return sessions.clone();
            }
        }
    })
    .await
    .expect("dryer worker did not commit the expected session")
}

async fn recorded_session(router: &Router, w: &Workshop, interrupted: Value) -> Uuid {
    let finished = read_sessions(router, w, 2, "recorded").await;
    assert_eq!(finished[0]["ended_at"], json!(at(100)));
    assert_eq!(finished[0]["spools"][0]["code"], "A2222");
    assert_eq!(finished[1], interrupted);
    serde_json::from_value(finished[0]["id"].clone()).unwrap()
}

async fn run_trace(release: Release, peer: Peer, refresh: PowerRefresh, source: SensorSource) {
    let w = &release.site.workshop;
    let (sources, router, devices) = inventory(&release, &refresh, source).await;
    let mut recipient = Provider::start().await;
    let destination = release.add(&recipient, true).await;
    let shelf = release.site.shelf_for(DRYING).await;
    let runtime = release.open().await;
    runtime
        .rules()
        .save(
            &w.admin,
            DRYING,
            None,
            Rule {
                condition: Some(conditions::SHELF),
                trigger: Trigger::DryingCompleted {
                    place: Place(PLACE),
                },
                ..to(drying(), destination)
            },
        )
        .await
        .unwrap();

    // Discovery already polled the direct plug at second zero. The first
    // publication poll must receive a newer instant.
    w.clock.store(1, Ordering::SeqCst);
    let mut monitor = sources
        .monitor(refresh, source, |access| {
            w.observations.dryer_writer(access)
        })
        .unwrap();
    let running = monitor.running().unwrap();
    let mut trace = Trace {
        peer: &peer,
        monitor: running,
        reports: running.reports(),
        clock: &w.clock,
    };
    let interrupted = trace.interrupted(&router, &devices, w).await;
    assert_eq!(runtime.reconcile().await, Ok(None));
    assert_eq!(runtime.rules().history(&w.other, DRYING).await.unwrap(), []);
    recipient.silent();
    drop(runtime);

    release
        .site
        .publish(&shelf, conditions::sample(40, Some(61.)))
        .await;
    trace.recover().await;
    monitor.retire().await.unwrap();
    let session = recorded_session(&router, w, interrupted).await;
    release
        .site
        .publish(&shelf, conditions::sample(101, Some(10.)))
        .await;

    verify_delivery_after_restart(&release, &mut recipient, session).await;
    peer.assert_no_controls();
}

async fn verify_delivery_after_restart(release: &Release, recipient: &mut Provider, session: Uuid) {
    let w = &release.site.workshop;
    let runtime = release.open().await;
    let preview = runtime.rules().preview(&w.other, DRYING).await.unwrap();
    assert_eq!(preview.len(), 1);
    assert_eq!(preview[0].fact.id, FactId(session));
    assert_eq!(preview[0].fact.at, at(100));
    assert_eq!(preview[0].decision, Decision::Notify);
    assert_eq!(
        preview[0].condition,
        Some(ConditionResult::Passed(conditions::evidence(
            40,
            Evidence::Measured(61.)
        )))
    );
    recipient.silent();
    let (result, ()) = tokio::join!(
        runtime.reconcile(),
        recipient.accept("Prism3D: An automation matched a completed drying session.")
    );
    assert_eq!(result, Ok(None));
    drop(runtime);

    let runtime = release.open().await;
    assert_eq!(runtime.reconcile().await, Ok(None));
    let runs = runtime.rules().history(&w.other, DRYING).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].evaluation, preview[0]);
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    recipient.silent();
}

#[tokio::test]
async fn direct_tasmota_gap_does_not_notify_but_a_recorded_completion_catches_up_after_restart() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let (peer, refresh, source) = Peer::plug(&release.site.workshop).await;
    run_trace(release, peer, refresh, source).await;
}

#[tokio::test]
async fn home_assistant_gap_does_not_notify_but_a_recorded_completion_catches_up_after_restart() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let (peer, refresh, source) = Peer::core(&release).await;
    run_trace(release, peer, refresh, source).await;
}

async fn discard(w: &Workshop) {
    let (_, router) = mount_ordered(
        w,
        SensorSource {
            id: id(6).into(),
            generation: id(7).into(),
        },
    )
    .await;
    let path = "/api/filament/automatic-drying/DRY";
    let response = request(&router, w, path, None).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 8192).await.unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    let session = &value["sessions"][0];
    assert_eq!(session["id"], json!(id(52)));
    let response = router
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!(
                    "{path}/{}?revision={}",
                    id(52),
                    session["revision"].as_str().unwrap()
                ))
                .header("cookie", &w.other_headers["cookie"])
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}

async fn detach_shelf(w: &Workshop) {
    use prism3d_contracts::host::devices_v1::bind_device_host;

    let _edit = w.edits.write().await;
    let channels = w.channels();
    let host = Arc::new(w.identity.home_assistant_devices(id(7).into()));
    let (grant, devices) = bind_device_host(ResourceOwner::Filament, host, channels.clone());
    let change = channels
        .edit(
            &devices,
            &grant,
            &w.admin,
            BindingEdit {
                resource: m::Resource::Place(id(70).into()),
                capability: Capability::RelativeHumidity,
                expected: Some(id(71).into()),
                selection: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(change.closed.unwrap().revision, id(71).into());
}

#[tokio::test]
async fn neither_a_discarded_completion_nor_a_detached_shelf_can_send_after_preview() {
    for discard_completion in [true, false] {
        let release = Release::new(ReleaseProduct::Filament).await;
        let mut provider = Provider::start().await;
        let destination = release.add(&provider, true).await;
        let shelf = release.site.shelf_for(DRYING).await;
        let w = &release.site.workshop;
        let runtime = release.open().await;
        let api = runtime.rules();
        api.save(
            &w.admin,
            DRYING,
            None,
            Rule {
                condition: Some(conditions::SHELF),
                ..to(drying(), destination)
            },
        )
        .await
        .unwrap();
        release
            .site
            .publish(&shelf, conditions::sample(1, Some(80.)))
            .await;
        release.site.finish_drying().await;
        w.clock.store(2, Ordering::SeqCst);
        let preview = api.preview(&w.other, DRYING).await.unwrap();
        assert_eq!(preview[0].decision, Decision::Notify);
        let problem = if discard_completion {
            discard(w).await;
            Problem::Gap
        } else {
            detach_shelf(w).await;
            Problem::Missing
        };
        assert_eq!(api.preview(&w.other, DRYING).await, Err(problem.into()));
        assert_eq!(runtime.reconcile().await, Ok(None));
        assert_eq!(api.list(&w.other).await.unwrap()[0].problem, Some(problem));
        assert_eq!(api.history(&w.other, DRYING).await.unwrap(), []);
        provider.silent();
    }
}
