mod choices;
#[path = "../../../contracts/tests/devices_v1/conformance.rs"]
mod conformance;
mod control;
mod peer;

use std::sync::atomic::{AtomicI64, Ordering};

use prism3d_contracts::{
    host::devices_v1::{Capability, Evidence},
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use prism3d_host_db::query_pool;
use sea_query::{Expr, Query};
use serde_json::json;
use test_support::HostDatabase;
use tokio::sync::RwLock;
use uuid::Uuid;

use super::*;
use crate::{
    observations::tests::{REVISION, configure},
    place_sensors::Places,
};
use conformance::{Event, Fixture, Workshop, assignment, at, target};
use peer::{Fault, Peer};

struct Installation {
    db: HostDatabase,
    peer: Peer,
    adapter: RwLock<HomeAssistantDevices>,
    second: Arc<AtomicI64>,
}

impl Installation {
    async fn new(kind: Capability) -> Self {
        let db = HostDatabase::start().await;
        let peer = Peer::start(kind, "/api/websocket").await;
        configure(&db.pool, &peer.address).await;
        let second = Arc::new(AtomicI64::new(20));
        let mut adapter = HomeAssistantDevices::manual(db.pool.clone(), Uuid::from_u128(3).into());
        let clock = second.clone();
        adapter.clock = Arc::new(move || at(clock.load(Ordering::SeqCst)));
        let catalog = adapter.discover().await.unwrap().unwrap();
        assert_eq!(catalog.targets().collect::<Vec<_>>(), [target(kind)]);
        Self {
            db,
            peer,
            adapter: RwLock::new(adapter),
            second,
        }
    }

    fn time(&self, second: i64) {
        self.second.store(second, Ordering::SeqCst);
    }

    async fn rotate(&self) -> Uuid {
        self.peer.change(|core| core.token = "rotated");
        self.replace(&self.peer.address, REVISION).await
    }

    async fn replace(&self, address: &str, expected: Uuid) -> Uuid {
        store::save(
            self.db.pool.begin().await.unwrap(),
            &Places::Absent,
            None,
            &store::Connection::manual(address.into(), "rotated".into()),
            Some(expected),
        )
        .await
        .unwrap()
    }
}

impl Provider for Installation {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        Box::pin(async { self.adapter.read().await.discover().await })
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move { self.adapter.read().await.hold(endpoint).await })
    }
}

impl Fixture for Installation {
    async fn event(&self, event: Event) {
        match event {
            Event::RotateCredentials => {
                self.rotate().await;
                self.adapter.read().await.refresh().await.unwrap();
            }
            Event::ReplaceGeneration => {
                let mut adapter = self.adapter.write().await;
                let clock = adapter.clock.clone();
                *adapter =
                    HomeAssistantDevices::manual(self.db.pool.clone(), Uuid::from_u128(13).into());
                adapter.clock = clock;
                adapter.refresh().await.unwrap();
            }
            Event::Disconnect => {
                self.time(30);
                self.peer.change(|core| core.fault = Fault::Disconnect);
                assert_eq!(self.discover().await, Err(DeviceError::Unavailable));
            }
            Event::LateReport | Event::Reconnect => {
                let late = matches!(event, Event::LateReport);
                if !late {
                    self.time(40);
                }
                self.peer.change(|core| core.recover(late));
                self.adapter.read().await.refresh().await.unwrap();
            }
            Event::ChangeSwitchOwner => self.peer.change(|core| core.fault = Fault::ChangeOwner),
            Event::DuplicateDiscovery => self
                .peer
                .change(|core| core.fault = Fault::DuplicateRegistry),
            Event::LoseReply => self.peer.change(|core| core.fault = Fault::LoseReply),
        }
    }

    fn sent(&self) -> Vec<(Target, SwitchState)> {
        self.peer.core.lock().unwrap().handoffs()
    }
}

async fn meter() -> Installation {
    Installation::new(Capability::Power).await
}

#[tokio::test]
async fn a_meter_source_distinguishes_startup_and_outage_from_retirement() {
    let setup = meter().await;
    let adapter = Arc::new(HomeAssistantDevices::manual(
        setup.db.pool.clone(),
        Uuid::from_u128(3).into(),
    ));
    let source = prism3d_contracts::host::devices_v1::MeterSource::new(adapter.clone());
    let endpoint = target(Capability::Power).endpoint;
    let refusal = |result: Result<_, _>| result.err();
    assert_eq!(
        refusal(source.hold(endpoint).await),
        Some(DeviceError::Unavailable)
    );
    assert_eq!(
        refusal(source.hold(target(Capability::Switch).endpoint).await),
        Some(DeviceError::Unsupported)
    );
    setup.peer.change(|core| core.fault = Fault::Disconnect);
    assert_eq!(adapter.refresh().await, Err(DeviceError::Unavailable));
    assert_eq!(
        refusal(source.hold(endpoint).await),
        Some(DeviceError::Unavailable)
    );
    setup.peer.change(|core| core.fault = Fault::Healthy);
    adapter.refresh().await.unwrap();
    assert_eq!(
        source.hold(endpoint).await.unwrap().target,
        target(Capability::Power)
    );
    setup.peer.change(|core| {
        core.registry.clear();
        core.states.clear();
    });
    adapter.refresh().await.unwrap();
    assert_eq!(
        refusal(source.hold(endpoint).await),
        Some(DeviceError::SourceChanged)
    );
    assert!(setup.sent().is_empty());
}

async fn outlet() -> Installation {
    Installation::new(Capability::Switch).await
}

#[tokio::test]
async fn overflowing_unpublished_outages_keeps_the_prefix_and_reports_loss_once() {
    let meter = meter().await;
    let adapter = meter.adapter.read().await;
    let mut live = adapter.live.lock().await;
    for second in 21..=1045 {
        let outages = live.failed(DeviceError::Unavailable, at(second));
        live.defer(outages);
    }
    drop(live);
    meter.time(1050);
    let poll = adapter.poll().await.unwrap().unwrap();
    assert!(poll.outages_lost);
    assert_eq!(poll.prior_outages.len(), 1024);
    assert_eq!(poll.prior_outages[0].observed_at(), at(21));
    assert_eq!(poll.prior_outages[1023].observed_at(), at(1044));
    let next = adapter.poll().await.unwrap().unwrap();
    assert!(!next.outages_lost);
    assert!(next.prior_outages.is_empty());
    assert_eq!(meter.sent(), []);
}

#[tokio::test]
async fn only_visible_channels_disclose_normalized_measurements() {
    conformance::access(meter().await, Capability::Power, conformance::watts(42.0)).await;
    for (kind, unit, value) in [
        (Capability::Temperature, Unit::Celsius, 20.0),
        (Capability::RelativeHumidity, Unit::Percent, 48.0),
        (Capability::Energy, Unit::KilowattHours, 1.5),
    ] {
        conformance::access(
            Installation::new(kind).await,
            kind,
            Evidence::Measurement {
                unit,
                reading: Reading::Available {
                    value: Finite::new(value).unwrap(),
                    target: None,
                    quality: Quality::Measured,
                },
            },
        )
        .await;
    }
}

#[tokio::test]
async fn a_meter_is_never_a_switch() {
    conformance::meter_only(meter().await).await;
}

#[tokio::test]
async fn duplicate_ownership_invalidates_previous_discovery() {
    conformance::ambiguous_discovery(meter().await).await;
}

#[tokio::test]
async fn rotation_invalidates_samples_and_replacement_retires_the_endpoint() {
    conformance::replacement(meter().await).await;
}

#[tokio::test]
async fn a_late_report_cannot_clear_a_disconnect() {
    conformance::reconnect(meter().await).await;
}

#[tokio::test]
async fn only_a_current_admin_and_exclusive_assignment_can_command_a_switch() {
    conformance::control(outlet().await).await;
}

#[tokio::test]
async fn ownership_is_rechecked_on_the_command_socket() {
    conformance::ownership(outlet().await).await;
}

#[tokio::test]
async fn lost_acknowledgement_is_not_replayed() {
    conformance::uncertain(outlet().await).await;
}

#[tokio::test]
async fn an_unconfigured_or_removed_manual_source_is_not_probed() {
    let db = HostDatabase::start().await;
    let provider = HomeAssistantDevices::manual(db.pool.clone(), Uuid::from_u128(3).into());
    assert_eq!(provider.discover().await, Ok(None));
    assert!(provider.power_choices().await.unwrap().is_none());
    let endpoint = target(Capability::Power).endpoint;
    assert_eq!(
        provider.hold(endpoint).await.err(),
        Some(DeviceError::SourceChanged)
    );
    let fixture = meter().await;
    store::remove(
        fixture.db.pool.begin().await.unwrap(),
        &Places::Absent,
        None,
        REVISION,
    )
    .await
    .unwrap();
    assert_eq!(fixture.discover().await, Ok(None));
    assert_eq!(
        fixture.hold(endpoint).await.err(),
        Some(DeviceError::SourceChanged)
    );
}

#[tokio::test]
async fn the_app_uses_only_the_supervisor_proxy_and_does_not_persist_its_credential() {
    let db = HostDatabase::start().await;
    let pool = &db.pool;
    let peer = Peer::start(Capability::Power, "/core/websocket").await;
    let adapter = HomeAssistantDevices::supervisor(
        pool.clone(),
        Uuid::from_u128(3).into(),
        Ingress::fixture(peer.port),
    );
    assert_eq!(adapter.discover().await, Err(DeviceError::Unavailable));
    let query = Query::insert()
        .into_table("home_assistant_connection")
        .columns(["source_id", "revision", "url"])
        .values_panic([
            Expr::val(Uuid::from_u128(1)),
            Expr::val(REVISION),
            Expr::val("supervisor"),
        ])
        .take();
    query_pool!(pool, query, query_with, execute).unwrap();
    let catalog = adapter.discover().await.unwrap().unwrap();
    assert_eq!(
        adapter.power_choices().await.err(),
        Some(DeviceError::Unsupported)
    );
    assert_eq!(
        catalog.targets().collect::<Vec<_>>(),
        [target(Capability::Power)]
    );
    assert!(store::load(pool).await.unwrap().is_none());
    assert_eq!(
        adapter
            .hold_manual_in(
                pool.begin_fence().await.unwrap(),
                target(Capability::Power).endpoint
            )
            .await
            .err(),
        Some(DeviceError::SourceChanged)
    );
    peer.change(|core| core.fault = Fault::Reject);
    assert_eq!(adapter.discover().await, Err(DeviceError::Unavailable));
    let other = meter().await;
    let app = HomeAssistantDevices::supervisor(
        other.db.pool.clone(),
        Uuid::from_u128(3).into(),
        Ingress::fixture(peer.port),
    );
    assert_eq!(app.discover().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn rotation_during_a_probe_discards_the_response_before_publication() {
    let fixture = meter().await;
    let pause = fixture.peer.pause("get_states");
    let (result, ()) = tokio::join!(fixture.discover(), async {
        pause.waiting.notified().await;
        fixture.rotate().await;
        pause.resume.notify_one();
    });
    assert_eq!(result, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn switching_back_does_not_resurrect_a_binding() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    let peer = Peer::start(Capability::Power, "/api/websocket").await;
    let revision = w.fixture.replace(&peer.address, REVISION).await;
    w.fixture.replace(&w.fixture.peer.address, revision).await;
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
    w.fixture.peer.change(|core| core.token = "rotated");
    let catalog = w.fixture.discover().await.unwrap().unwrap();
    let new = catalog.targets().next().unwrap();
    assert_ne!(
        new.endpoint.source,
        target(Capability::Power).endpoint.source
    );
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn a_disconnect_supersedes_an_earlier_unavailable_report() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    w.fixture
        .peer
        .change(|core| core.states[0]["state"] = json!("unavailable"));
    w.fixture.discover().await.unwrap();
    assert_eq!(
        w.read().await.unwrap().unwrap().freshness,
        Freshness::Unavailable
    );
    w.fixture.event(Event::Disconnect).await;
    w.fixture
        .peer
        .change(|core| core.states[0]["state"] = json!("42"));
    w.fixture.event(Event::LateReport).await;
    let gap = w.read().await.unwrap().unwrap();
    assert_eq!(gap.freshness, Freshness::Unavailable);
    assert_eq!(gap.sample.observed_at(), at(30));
}

#[tokio::test]
async fn a_still_registered_meter_without_a_class_is_unavailable_not_removed() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    w.fixture.time(30);
    w.fixture
        .peer
        .change(|core| core.states[0]["attributes"] = json!({}));
    w.fixture.discover().await.unwrap();
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(live.freshness, Freshness::Unavailable);
    assert_eq!(live.sample.observed_at(), at(30));
}

#[tokio::test]
async fn a_backward_clock_step_between_rotations_cannot_restore_a_retired_sample() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    let revision = w.fixture.rotate().await;
    w.fixture.time(15);
    w.fixture.discover().await.unwrap();
    assert_eq!(w.read().await, Ok(None));
    w.fixture.replace(&w.fixture.peer.address, revision).await;
    w.fixture.time(25);
    w.fixture.discover().await.unwrap();
    assert_eq!(w.read().await, Ok(None));
    w.fixture.event(Event::Reconnect).await;
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.observed_at(),
        at(40)
    );
}

#[tokio::test]
async fn a_silent_registered_meter_survives_rotation_without_its_previous_sample() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    let state = w.fixture.peer.core.lock().unwrap().states.pop().unwrap();
    w.fixture.event(Event::RotateCredentials).await;
    assert_eq!(w.read().await, Ok(None));
    w.fixture.peer.change(|core| core.states.push(state));
    w.fixture.event(Event::Reconnect).await;
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(live.sample.evidence(), conformance::watts(0.0));
    assert_ne!(live.sample.target().revision, REVISION.into());
}

#[tokio::test]
async fn a_silent_registered_meter_recovers_only_on_a_newer_report() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    let state = w.fixture.peer.core.lock().unwrap().states.pop().unwrap();
    w.fixture.time(30);
    w.fixture.discover().await.unwrap();
    let gap = w.read().await.unwrap().unwrap();
    assert_eq!(gap.freshness, Freshness::Unavailable);
    w.fixture.peer.change(|core| core.states.push(state));
    w.fixture.discover().await.unwrap();
    assert_eq!(w.read().await, Ok(Some(gap)));
    w.fixture.event(Event::Reconnect).await;
    assert_eq!(w.read().await.unwrap().unwrap().freshness, Freshness::Fresh);
}

#[tokio::test]
async fn a_rename_keeps_identity_but_a_reused_entity_name_is_not_a_binding() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    let first = w.read().await.unwrap().unwrap();
    w.fixture.peer.change(|core| {
        core.registry[0]["entity_id"] = json!("sensor.renamed");
        core.states[0]["entity_id"] = json!("sensor.renamed");
    });
    w.fixture.discover().await.unwrap();
    assert_eq!(w.read().await, Ok(Some(first)));
    w.fixture
        .peer
        .change(|core| core.registry[0]["id"] = json!(Uuid::from_u128(54)));
    w.fixture.discover().await.unwrap();
    assert_eq!(w.read().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn a_changed_retry_or_broken_timestamp_never_extends_a_measurement() {
    let w = Workshop::new(meter().await, assignment(Capability::Power));
    w.fixture
        .peer
        .change(|core| core.states[0]["state"] = json!("0.123"));
    w.fixture.discover().await.unwrap();
    let gap = w.read().await.unwrap().unwrap();
    assert_eq!(gap.freshness, Freshness::Unavailable);
    for invalid in [json!(null), json!("invalid"), json!(at(42).to_rfc3339())] {
        w.fixture
            .peer
            .change(|core| core.states[0]["last_reported"] = invalid);
        w.fixture.discover().await.unwrap();
        assert_eq!(w.read().await, Ok(Some(gap)));
    }
    w.fixture.event(Event::Reconnect).await;
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.evidence(),
        conformance::watts(0.0)
    );
}

#[tokio::test]
async fn kelvin_converts_to_celsius_and_a_quiet_read_does_not_renew_the_deadline() {
    let w = Workshop::new(
        Installation::new(Capability::Temperature).await,
        assignment(Capability::Temperature),
    );
    w.fixture.time(21);
    w.fixture.peer.change(|core| {
        core.states[0]["state"] = json!("293.15");
        core.states[0]["attributes"]["unit_of_measurement"] = json!("K");
        core.states[0]["last_reported"] = json!(at(21).to_rfc3339());
    });
    w.fixture.discover().await.unwrap();
    let live = w.read().await.unwrap().unwrap();
    assert_eq!(
        live.sample.evidence(),
        Evidence::Measurement {
            unit: Unit::Celsius,
            reading: Reading::Available {
                value: Finite::new(20.0).unwrap(),
                target: None,
                quality: Quality::Measured
            },
        }
    );
    w.fixture.time(111);
    w.fixture.discover().await.unwrap();
    let stale = w.read().await.unwrap().unwrap();
    assert_eq!(stale.sample, live.sample);
    assert_eq!(stale.freshness, Freshness::Stale);
}

#[tokio::test]
async fn an_interval_meter_and_unowned_or_disabled_channels_are_not_choices() {
    let fixture = Installation::new(Capability::Energy).await;
    fixture.peer.change(|core| {
        core.states[0]["attributes"]["state_class"] = json!("measurement");
        for (n, entity) in ["switch.bad,*", "sensor.disabled", "sensor.orphan"]
            .into_iter()
            .enumerate()
        {
            core.registry.push(json!({
                "entity_id": entity, "id": Uuid::from_u128(80 + u128::try_from(n).unwrap()),
                "device_id": Uuid::from_u128(4), "disabled_by": null,
            }));
            core.states.push(
                json!({"entity_id": entity, "state": "on", "attributes": {"device_class":"power","unit_of_measurement":"W"}}),
            );
        }
        core.registry[2]["disabled_by"] = json!("user");
        core.registry[3]["device_id"] = json!(null);
        core.states
            .push(json!({"entity_id":"sensor.unregistered","state":"4","attributes":{}}));
    });
    let catalog = fixture.discover().await.unwrap().unwrap();
    assert_eq!(catalog.targets().count(), 0);
    let choices = fixture
        .adapter
        .read()
        .await
        .power_choices()
        .await
        .unwrap()
        .unwrap();
    assert!(choices.devices.is_empty());
}

#[tokio::test]
async fn conflicting_or_oversized_snapshots_cannot_hide_a_second_owner() {
    let fixture = meter().await;
    fixture
        .peer
        .change(|core| core.fault = Fault::DuplicateState);
    assert_eq!(fixture.discover().await, Err(DeviceError::Ambiguous));
    fixture.peer.change(|core| {
        core.fault = Fault::Healthy;
        core.states.resize(16_385, core.states[0].clone());
    });
    assert_eq!(fixture.discover().await, Err(DeviceError::Unavailable));
    fixture.peer.change(|core| {
        core.states.truncate(1);
        core.registry.resize(16_385, core.registry[0].clone());
    });
    assert_eq!(fixture.discover().await, Err(DeviceError::Unavailable));
}
