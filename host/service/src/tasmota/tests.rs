//! The real adapter talks only to this test's loopback HTTP peer.

#[path = "../../../../crates/contracts/tests/devices_v1/conformance.rs"]
mod conformance;
mod handoff;
mod refresh;

use std::{
    net::Ipv4Addr,
    sync::{
        Mutex as StdMutex,
        atomic::{AtomicI64, Ordering},
    },
};

use axum::{
    Router,
    extract::{Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingGrant, SensorBindingHold, SensorSource, bind_sensor_source,
    },
    observations::{
        dryer_inputs_v1::{
            DryerInputBinding, DryerInputScope, MeterBinding, PowerReading, Watts,
            bind_dryer_writer,
        },
        measurements_v1::{BindingScope, Finite, Quality, Reading, Resource, Unit},
    },
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use uuid::Uuid;

use super::*;
use conformance::{Event, Fixture, Workshop, assignment, at, source, target, watts};

const MAC: &str = "02:00:00:00:00:01";
const PASSWORD: &str = "fixture&only";

fn registration() -> Registration {
    Registration {
        version: source(),
        generation: Uuid::from_u128(3).into(),
        device: Uuid::from_u128(4).into(),
        channel: Uuid::from_u128(5).into(),
        enrolled: Enrolled::default(),
    }
}

fn report(power: f64) -> Value {
    json!({
        "StatusNET": {"Mac": MAC, "IPAddress": "192.0.2.1"},
        "StatusSTS": {"POWER": "OFF", "Wifi": {"RSSI": 45}},
        "StatusSNS": {"ENERGY": {"Power": power, "Today": 8.1}}
    })
}

struct Peer {
    status: Value,
    lost: bool,
    sent: Vec<SwitchState>,
    password: Option<&'static str>,
    delayed_reply: Option<handoff::Delay>,
}

async fn respond(
    AxumState(peer): AxumState<Arc<StdMutex<Peer>>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let (answer, delay) = {
        let mut peer = peer.lock().unwrap();
        let before = peer.sent.len();
        let answer = peer_response(&mut peer, headers, query);
        let delay = if before != peer.sent.len() {
            peer.delayed_reply.take()
        } else {
            None
        };
        (answer, delay)
    };
    if let Some(delay) = delay {
        delay.wait().await;
    }
    answer
}

fn peer_response(peer: &mut Peer, headers: HeaderMap, query: HashMap<String, String>) -> Response {
    let auth = peer
        .password
        .map(|p| format!("Basic {}", STANDARD.encode(format!("admin:{p}"))));
    // Without WebPassword the firmware accepts requests even when the
    // supplied Basic credentials are stale. That is not proof of control.
    if auth
        .as_ref()
        .is_some_and(|expected| headers.get("authorization") != Some(&expected.parse().unwrap()))
        || query.len() != 1
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let state = match query["cmnd"].as_str() {
        "Status 0" => {
            return match &peer.status {
                Value::Null => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                Value::String(text) if text == "redirect" => {
                    Redirect::temporary("/cm?cmnd=Power1%20ON").into_response()
                }
                Value::String(text) => text.clone().into_response(),
                status => axum::Json(status.clone()).into_response(),
            };
        }
        "Power1 ON" => SwitchState::On,
        "Power1 OFF" => SwitchState::Off,
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    peer.sent.push(state);
    if peer.lost {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let reply = match state {
        SwitchState::On => "ON",
        SwitchState::Off => "OFF",
    };
    axum::Json(json!({"POWER":reply})).into_response()
}

struct Plug {
    adapter: Tasmota,
    peer: Arc<StdMutex<Peer>>,
    port: u16,
    time: Arc<AtomicI64>,
    _server: Server,
}

struct Server(tokio::task::JoinHandle<std::io::Result<()>>);

impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Plug {
    async fn start(purpose: Access, status: Value) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let password = (purpose == Access::DedicatedOutlet).then_some(PASSWORD);
        let peer = Arc::new(StdMutex::new(Peer {
            status,
            lost: false,
            sent: vec![],
            password,
            delayed_reply: None,
        }));
        let router = Router::new()
            .route("/cm", get(respond))
            .with_state(peer.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await });
        let adapter = Tasmota::new(
            registration(),
            Connection::loopback(port, MAC, password.map(str::to_owned)),
            purpose,
        )
        .unwrap();
        let time = Arc::new(AtomicI64::new(20));
        let clock = time.clone();
        adapter.state.lock().await.now = Arc::new(move || at(clock.load(Ordering::SeqCst)));
        adapter.poll().await.unwrap().status().unwrap();
        time.store(21, Ordering::SeqCst);
        Self {
            adapter,
            peer,
            port,
            time,
            _server: Server(task),
        }
    }

    fn answer(&self, at: i64, status: Value) {
        self.time.store(at, Ordering::SeqCst);
        self.peer.lock().unwrap().status = status;
    }

    async fn meter() -> Self {
        Self::start(Access::Monitor, report(42.0)).await
    }

    async fn outlet() -> Self {
        Self::start(Access::DedicatedOutlet, report(42.0)).await
    }

    async fn restart(&mut self) {
        let mut saved = self.adapter.registration().await.unwrap();
        let roles = serde_json::to_vec(&saved.enrolled).unwrap();
        saved.enrolled = serde_json::from_slice(&roles).unwrap();
        self.adapter = Tasmota::new(
            saved,
            Connection::loopback(self.port, MAC, Some(PASSWORD.into())),
            Access::DedicatedOutlet,
        )
        .unwrap();
        let clock = self.time.clone();
        self.adapter.state.lock().await.now = Arc::new(move || at(clock.load(Ordering::SeqCst)));
    }
}

impl Provider for Plug {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        self.adapter.discover()
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        self.adapter.hold(endpoint)
    }
}

impl Fixture for Plug {
    async fn event(&self, event: Event) {
        match event {
            Event::DuplicateDiscovery => {
                self.peer.lock().unwrap().status["StatusSTS"]["POWER1"] = json!("ON");
            }
            Event::RotateCredentials | Event::ReplaceGeneration => {
                let mut ids = self.adapter.registration().await.unwrap();
                let old = ids.version;
                ids.version.revision = Uuid::new_v4().into();
                if matches!(event, Event::ReplaceGeneration) {
                    ids.generation = Uuid::new_v4().into();
                    ids.enrolled = Enrolled::default();
                }
                self.peer.lock().unwrap().password = Some("changed");
                self.adapter
                    .replace(
                        old,
                        ids,
                        Connection::loopback(self.port, MAC, Some("changed".into())),
                    )
                    .await
                    .unwrap();
            }
            Event::Disconnect => {
                self.answer(30, Value::Null);
                assert_eq!(
                    self.adapter.poll().await.unwrap().status(),
                    Err(DeviceError::Unavailable)
                );
            }
            Event::LateReport => {
                self.answer(25, report(42.0));
                assert_eq!(
                    self.adapter.poll().await.unwrap_err(),
                    DeviceError::NotFresh
                );
                self.time.store(31, Ordering::SeqCst);
            }
            Event::Reconnect => {
                let mut next = report(0.0);
                next["StatusSTS"]["POWER"] = json!("ON");
                self.answer(40, next);
                self.adapter.poll().await.unwrap().status().unwrap();
            }
            Event::LoseReply => self.peer.lock().unwrap().lost = true,
            Event::ChangeSwitchOwner => {
                self.peer.lock().unwrap().status["StatusNET"]["Mac"] = json!("02:00:00:00:00:02");
            }
        }
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.peer
            .lock()
            .unwrap()
            .sent
            .iter()
            .map(|&state| (target(Capability::Switch), state))
            .collect()
    }
}

#[tokio::test]
async fn restart_offline_preserves_enrolled_roles_but_not_the_last_switch_state() {
    let mut plug = Plug::outlet().await;
    plug.answer(30, Value::Null);
    plug.restart().await;
    let w = Workshop::new(plug, assignment(Capability::Switch));
    let poll = w.fixture.adapter.poll().await.unwrap();
    assert_eq!(poll.status(), Err(DeviceError::Unavailable));
    assert_eq!(poll.samples().len(), 2);
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.evidence(),
        Evidence::Switch(None)
    );
    let relay = target(Capability::Switch);
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), []);
    let source = w
        .fixture
        .hold(target(Capability::Power).endpoint)
        .await
        .unwrap();
    let (hold, scope, _) = dryer(10);
    assert_eq!(
        poll.dryer_input(&*source, &hold, scope).unwrap().power(),
        PowerReading::Unavailable
    );
    drop(source);
    w.fixture.event(Event::Reconnect).await;
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Fresh);
}

#[tokio::test]
async fn an_enrolled_counter_missing_since_restart_is_unavailable_not_removed() {
    let mut initial = report(42.0);
    initial["StatusSNS"]["ENERGY"]["Total"] = json!(12.0);
    let mut plug = Plug::start(Access::DedicatedOutlet, initial).await;
    plug.answer(30, report(70.0));
    plug.restart().await;
    let w = Workshop::new(plug, assignment(Capability::Energy));
    let catalog = w.fixture.discover().await.unwrap().unwrap();
    assert!(!catalog.targets().any(|t| t == target(Capability::Energy)));
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(live.freshness, Freshness::Unavailable);
    assert_eq!(
        live.sample.evidence(),
        Evidence::Measurement {
            unit: Unit::KilowattHours,
            reading: Reading::Unavailable,
        }
    );
}

#[tokio::test]
async fn a_replacement_starts_with_its_own_enrollment_and_never_inherits_a_relay() {
    let plug = Plug::outlet().await;
    let saved = plug.adapter.registration().await.unwrap();
    assert!(matches!(
        Tasmota::new(
            saved,
            Connection::loopback(plug.port, MAC, None),
            Access::Monitor
        ),
        Err(DeviceError::Forbidden)
    ));
    let mut ids = saved;
    ids.generation = Uuid::from_u128(222).into();
    ids.version.revision = Uuid::from_u128(333).into();
    ids.enrolled = Plug::meter()
        .await
        .adapter
        .registration()
        .await
        .unwrap()
        .enrolled;
    let connection = Connection::loopback(plug.port, MAC, Some(PASSWORD.into()));
    plug.adapter
        .replace(saved.version, ids, connection)
        .await
        .unwrap();
    plug.answer(30, Value::Null);
    let poll = plug.adapter.poll().await.unwrap();
    assert_eq!(poll.samples().len(), 1);
    let power = ids.target(Capability::Power);
    assert_eq!(poll.samples()[0].target(), power);
    assert_eq!(poll.samples()[0].freshness(at(30)), Freshness::Unavailable);
    for missing in [
        saved.target(Capability::Power),
        ids.target(Capability::Switch),
    ] {
        assert!(matches!(
            plug.hold(missing.endpoint).await,
            Err(DeviceError::SourceChanged)
        ));
    }
}

#[tokio::test]
async fn meter_conformance() {
    conformance::access(Plug::meter().await, Capability::Power, watts(42.0)).await;
    conformance::meter_only(Plug::meter().await).await;
    conformance::replacement(Plug::meter().await).await;
    conformance::ambiguous_discovery(Plug::meter().await).await;
    conformance::reconnect(Plug::meter().await).await;
}

#[tokio::test]
async fn cumulative_energy_is_not_an_instantaneous_heater_reading() {
    let status = json!({
        "StatusNET": {"Mac": MAC},
        "StatusSNS": {"ENERGY": {"Total": 17.125, "Today": 1.25, "Yesterday": 2.5}}
    });
    let energy = Evidence::Measurement {
        unit: Unit::KilowattHours,
        reading: Reading::Available {
            value: Finite::new(17.125).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    };
    conformance::access(
        Plug::start(Access::Monitor, status).await,
        Capability::Energy,
        energy,
    )
    .await;
}

#[tokio::test]
async fn switch_conformance() {
    conformance::control(Plug::outlet().await).await;
    conformance::uncertain(Plug::outlet().await).await;
    conformance::ownership(Plug::outlet().await).await;
}

#[tokio::test]
async fn an_outlet_must_still_be_protected_and_still_match_at_handoff() {
    let w = Workshop::new(Plug::outlet().await, assignment(Capability::Switch));
    let relay = target(Capability::Switch);
    w.fixture.peer.lock().unwrap().password = None;
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::Forbidden));
    w.fixture.peer.lock().unwrap().password = Some(PASSWORD);
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::NotFresh));
    w.fixture.answer(23, report(60.0));
    w.fixture.adapter.poll().await.unwrap();
    w.fixture.peer.lock().unwrap().status["StatusSTS"] = json!({"POWER1":"ON"});
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), []);
    w.fixture.time.store(24, Ordering::SeqCst);
    w.fixture.adapter.poll().await.unwrap();
    assert_eq!(
        w.devices
            .set_switch(&w.grant, &w.admin, w.key, relay, SwitchState::Off)
            .await,
        Ok(SwitchOutcome::Acknowledged)
    );
    assert_eq!(w.fixture.sent(), [(relay, SwitchState::Off)]);
}

#[tokio::test]
async fn a_lost_ack_requires_fresh_evidence_not_a_second_send() {
    let w = Workshop::new(Plug::outlet().await, assignment(Capability::Switch));
    let relay = target(Capability::Switch);
    w.fixture.event(Event::LoseReply).await;
    assert_eq!(
        w.switch(&w.admin, relay).await,
        Ok(SwitchOutcome::Uncertain)
    );
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), [(relay, SwitchState::On)]);
}

#[tokio::test]
async fn a_stale_or_missing_relay_cannot_be_used_as_a_command_target() {
    let w = Workshop::new(Plug::outlet().await, assignment(Capability::Switch));
    let relay = target(Capability::Switch);
    w.fixture.time.store(30, Ordering::SeqCst);
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Stale);
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::NotFresh));
    let mut meter = report(0.0);
    meter["StatusSTS"] = json!({});
    w.fixture.answer(31, meter);
    let catalog = w.fixture.discover().await.unwrap().unwrap();
    assert_eq!(
        catalog.targets().collect::<Vec<_>>(),
        [target(Capability::Power)]
    );
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.evidence(),
        Evidence::Switch(None)
    );
    assert_eq!(w.switch(&w.admin, relay).await, Err(DeviceError::NotFresh));
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn an_ambiguous_device_stays_blocked_even_if_the_next_reply_looks_valid() {
    let w = Workshop::new(Plug::outlet().await, assignment(Capability::Switch));
    w.fixture.peer.lock().unwrap().status["StatusSTS"] = json!({"POWER1":"OFF","POWER2":"OFF"});
    assert_eq!(w.fixture.discover().await, Err(DeviceError::Ambiguous));
    w.fixture.answer(22, report(42.0));
    assert_eq!(w.fixture.discover().await, Err(DeviceError::Ambiguous));
    assert_eq!(
        w.fixture.adapter.registration().await,
        Err(DeviceError::Ambiguous)
    );
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Err(DeviceError::Ambiguous)
    );
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn invalid_and_redirected_responses_do_not_grant_control_or_repeat_old_watts() {
    let w = Workshop::new(Plug::outlet().await, assignment(Capability::Power));
    let mut invalid_state = report(0.0);
    invalid_state["StatusSTS"]["POWER"] = json!("UNKNOWN");
    for (at, reply, expected) in [
        (22, json!("redirect"), DeviceError::Unavailable),
        (23, json!(" ".repeat(32769)), DeviceError::InvalidReading),
        (24, json!("not json"), DeviceError::InvalidReading),
        (25, invalid_state, DeviceError::InvalidReading),
    ] {
        w.fixture.answer(at, reply);
        assert_eq!(w.fixture.discover().await, Err(expected));
        assert_eq!(
            w.read().await.unwrap().unwrap().freshness,
            Freshness::Unavailable
        );
    }
    assert_eq!(w.fixture.sent(), []);
}

#[tokio::test]
async fn a_hold_excludes_rotation_and_old_or_retargeted_edits_fail_closed() {
    let plug = Plug::outlet().await;
    let mut next = plug.adapter.registration().await.unwrap();
    next.version.revision = Uuid::from_u128(30).into();
    let connection = || Connection::loopback(plug.port, MAC, Some("changed".into()));
    let hold = plug.hold(target(Capability::Power).endpoint).await.unwrap();
    let change = plug.adapter.replace(source(), next, connection());
    tokio::pin!(change);
    assert!(matches!(
        futures_util::poll!(&mut change),
        std::task::Poll::Pending
    ));
    drop(hold);
    change.await.unwrap();
    assert_eq!(
        plug.adapter.replace(source(), next, connection()).await,
        Err(DeviceError::SourceChanged)
    );
    let expected = next.version;
    next.version.revision = Uuid::from_u128(31).into();
    let changed = Connection::loopback(plug.port, "02:00:00:00:00:02", Some("changed".into()));
    assert_eq!(
        plug.adapter.replace(expected, next, changed).await,
        Err(DeviceError::SourceChanged)
    );
    let open = Connection::loopback(plug.port, MAC, None);
    assert_eq!(
        plug.adapter.replace(expected, next, open).await,
        Err(DeviceError::Forbidden)
    );
}

#[test]
fn only_a_pinned_private_ipv4_device_is_accepted_and_credentials_are_redacted() {
    for address in [
        "127.0.0.1",
        "169.254.169.254",
        "8.8.8.8",
        "0.0.0.0",
        "224.0.0.1",
    ] {
        assert_eq!(
            Connection::new(address.parse().unwrap(), MAC, None).unwrap_err(),
            DeviceError::Unsupported
        );
    }
    let ip = Ipv4Addr::new(192, 168, 1, 10);
    for mac in [
        "",
        "ab:00:00:00:00:00",
        "00:00:00:00:00:00",
        "02:ff:00:00:00",
        "02:ff:00:00:00:00:00",
    ] {
        assert_eq!(
            Connection::new(ip, mac, None).unwrap_err(),
            DeviceError::Unsupported
        );
    }
    for p in ["", "abc\n", &"x".repeat(33)] {
        assert_eq!(
            Connection::new(ip, MAC, Some(p.into())).unwrap_err(),
            DeviceError::Unsupported
        );
    }
    let config = Connection::new(ip, MAC, Some(PASSWORD.into())).unwrap();
    assert!(!format!("{config:?}").contains(PASSWORD));
    assert!(matches!(
        Tasmota::new(
            registration(),
            Connection::new(ip, MAC, None).unwrap(),
            Access::DedicatedOutlet
        ),
        Err(DeviceError::Forbidden)
    ));
}

fn dryer(from: i64) -> (SensorBindingHold, DryerInputScope, SensorBindingGrant) {
    let place = Uuid::from_u128(12).into();
    let channels = [Capability::Power, Capability::Energy].map(|kind| BindingScope {
        resource: Resource::Place(place),
        revision: Uuid::new_v4().into(),
        series: target(kind).endpoint.series().unwrap(),
        from: at(10),
        until: None,
    });
    let [power, energy] = channels.map(|s| MeterBinding {
        revision: s.revision,
        series: s.series,
    });
    let binding = DryerInputBinding::try_new(place, power, Some(energy)).unwrap();
    let scope = DryerInputScope::try_new(binding, at(from), None).unwrap();
    let (grant, access) = bind_sensor_source(SensorSource {
        id: power.series.source,
        generation: power.series.generation,
    });
    let snapshot = || {
        access
            .snapshot(&grant, channels.to_vec(), vec![scope])
            .unwrap()
    };
    let hold = access
        .intersect_under_hold(&grant, &snapshot(), snapshot(), ())
        .unwrap();
    (hold, scope, grant)
}

#[tokio::test]
async fn a_dryer_gets_correlated_watts_and_total_kwh_then_a_gap_without_switching_the_plug() {
    let plug = Plug::outlet().await;
    let meter = target(Capability::Power).endpoint;
    let mut active = report(180.5);
    active["StatusSNS"]["ENERGY"]["Total"] = json!(19.73);
    plug.answer(22, active);
    let poll = plug.adapter.poll().await.unwrap();
    let source = plug.hold(meter).await.unwrap();
    let (hold, scope, grant) = dryer(10);
    let input = poll.dryer_input(&*source, &hold, scope).unwrap();
    let (publisher, verifier) = bind_dryer_writer(&grant);
    let proof = publisher.issue(&hold, scope).unwrap();
    assert_eq!(verifier.authorize(&proof, &hold, input), Ok(()));
    assert_eq!(input.observed_at(), at(22));
    let PowerReading::Available(watts) = input.power() else {
        panic!("expected measured power")
    };
    assert_eq!(watts.get(), 180.5);
    assert_eq!(input.energy().unwrap().get(), 19.73);
    assert_eq!(poll.dryer_input(&*source, &hold, scope).unwrap(), input);
    assert_eq!(
        poll.dryer_input(&*source, &dryer(10).0, scope),
        Err(DeviceError::BindingChanged)
    );
    assert_eq!(poll.samples().len(), 3);
    drop((source, hold));
    let mut standby = report(0.0);
    standby["StatusSNS"]["ENERGY"]["Total"] = json!("unknown");
    plug.answer(23, standby);
    let next = plug.adapter.poll().await.unwrap();
    let source = plug.hold(meter).await.unwrap();
    let (hold, scope, _) = dryer(10);
    let zero = next.dryer_input(&*source, &hold, scope).unwrap();
    assert_eq!(zero.energy(), None);
    assert_eq!(
        zero.power(),
        PowerReading::Available(Watts::try_new(0.0).unwrap())
    );
    drop((source, hold));
    plug.answer(24, Value::Null);
    let gap = plug.adapter.poll().await.unwrap();
    let source = plug.hold(meter).await.unwrap();
    let (hold, scope, _) = dryer(10);
    let outage = gap.dryer_input(&*source, &hold, scope).unwrap();
    assert_eq!(outage.power(), PowerReading::Unavailable);
    assert_eq!(outage.energy(), None);
    assert_eq!(plug.sent(), []);
}

#[tokio::test]
async fn a_new_binding_or_rotated_connection_cannot_adopt_an_earlier_projection() {
    let plug = Plug::meter().await;
    let meter = target(Capability::Power).endpoint;
    let poll = plug.adapter.poll().await.unwrap();
    let source = plug.hold(meter).await.unwrap();
    let (hold, future, _) = dryer(30);
    assert_eq!(
        poll.dryer_input(&*source, &hold, future),
        Err(DeviceError::BindingChanged)
    );
    drop((source, hold));
    plug.event(Event::RotateCredentials).await;
    let source = plug.hold(meter).await.unwrap();
    let (hold, scope, _) = dryer(10);
    assert_eq!(
        poll.dryer_input(&*source, &hold, scope),
        Err(DeviceError::SourceChanged)
    );
}
