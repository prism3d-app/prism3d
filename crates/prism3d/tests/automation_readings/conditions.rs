//! The session is Filament's fact. Its independently assigned shelf uses
//! the same registered recorder as existing reading triggers.

use super::*;
use prism3d_contracts::automations_v1::{ConditionResult, Evaluation, ReadingCondition};

pub(super) const SHELF: ReadingCondition = ReadingCondition {
    resource: Resource::Location(Place(id(70))),
    binding: Binding(id(71)),
    metric: Metric::HumidityPercent,
    above: 30.,
};

fn gated() -> Rule {
    Rule {
        condition: Some(SHELF),
        ..drying()
    }
}

fn humidity() -> Consumer {
    let mut shelf = consumer();
    shelf.scope.resource = m::Resource::Place(id(70).into());
    shelf.scope.revision = id(71).into();
    shelf.scope.series.device = id(72).into();
    shelf.scope.series.channel = id(73).into();
    shelf.scope.series.capability = m::Capability::RelativeHumidity;
    shelf
}

impl Site {
    async fn shelf(&self) -> ProducerGrant {
        self.shelf_for(RULE).await
    }

    pub(super) async fn shelf_for(&self, rule: RuleId) -> ProducerGrant {
        let w = &self.workshop;
        seed!(
            &w.inventory,
            sqlx::query(
                "insert into places (id,code,kind,name,column_count,row_count)
                 values ($1,'SHF','shelf','Private shelf',1,1)"
            )
            .bind(id(70))
        );
        seed!(&w.inventory, sqlx::query(
            "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
             values ($1,$2,'humidity',$3,$4,$5,$6,'2025-01-01T00:00:00.000000Z')"
        ).bind(id(70)).bind(id(71)).bind(id(6)).bind(id(7)).bind(id(72)).bind(id(73)));
        let mut sensor = humidity();
        sensor.requirements[0].rule = rule.0.into();
        w.recorder
            .lock()
            .await
            .register(sensor.scope.series, vec![sensor], Phase::Idle, at(0))
            .await
            .unwrap()
    }

    pub(super) async fn publish(&self, producer: &ProducerGrant, sample: Observation) {
        let mut recorder = self.workshop.recorder.lock().await;
        assert_eq!(
            recorder.submit(producer, sample).await,
            Ok(Receipt::Committed)
        );
    }
}

pub(super) fn sample(second: i64, value: Option<f64>) -> Observation {
    Observation {
        series: humidity().scope.series,
        ..observation(second, value)
    }
}

pub(super) fn evidence(second: i64, value: Evidence) -> Fact {
    Fact {
        id: FactId(id(1000 + u128::try_from(second).unwrap())),
        revision: NonZeroU64::MIN,
        at: at(second),
        evidence: value,
    }
}

#[tokio::test]
async fn restart_uses_the_recorded_end_and_latest_event_time_not_arrival_or_worker_time() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let installation = Installation::new(ReleaseProduct::Filament);
    let runtime = site.open(&installation).await;
    site.publish(&producer, sample(40, Some(30.1))).await;
    let saved = runtime
        .rules()
        .save(&w.admin, RULE, None, gated())
        .await
        .unwrap();
    drop(runtime);
    site.complete(52, 100).await;
    // A full page of newer arrivals is not a complete answer for T.
    for second in 101..=165 {
        site.publish(&producer, sample(second, Some(10.))).await;
    }
    site.publish(&producer, sample(39, Some(1.))).await;
    w.clock.store(900, Ordering::SeqCst);
    let runtime = site.open(&installation).await;
    let api = runtime.rules();
    let expected = Evaluation {
        fact: Fact {
            id: FactId(id(52)),
            revision: NonZeroU64::MIN,
            at: at(100),
            evidence: Evidence::DryingCompleted,
        },
        since: None,
        decision: Decision::Notify,
        condition: Some(ConditionResult::Passed(evidence(
            40,
            Evidence::Measured(30.1),
        ))),
    };
    for _ in 0..2 {
        assert_eq!(api.preview(&w.other, RULE).await, Ok(vec![expected]));
        assert_eq!(api.list(&w.other).await, Ok(vec![saved]));
        assert_eq!(api.history(&w.admin, RULE).await.unwrap(), []);
        assert_eq!(w.sent(), []);
    }
    assert_eq!(runtime.reconcile().await, Ok(None));
    drop(runtime);
    site.publish(&producer, sample(100, Some(1.))).await;
    let runtime = site.open(&installation).await;
    assert_eq!(runtime.reconcile().await, Ok(None));
    let runs = runtime.rules().history(&w.other, RULE).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].rule, gated());
    assert_eq!(runs[0].evaluation, expected);
    assert_eq!(runs[0].evaluated_at, at(900));
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    assert_eq!(w.sent(), [expected.fact]);
}

async fn publish_mixed_quality(site: &Site, producer: &ProducerGrant) {
    for (second, value) in [(40, 50.), (102, 30.), (103, 29.), (101, 88.), (106, 31.)] {
        site.publish(producer, sample(second, Some(value))).await;
    }
    let mut stale = sample(199, Some(85.));
    stale.observed_at = at(200) - TimeDelta::nanoseconds(1);
    site.publish(producer, stale).await;
    let mut estimate = sample(104, Some(99.));
    if let m::Reading::Available { quality, .. } = &mut estimate.reading {
        *quality = m::Quality::Estimated;
    }
    site.publish(producer, estimate).await;
    site.publish(producer, sample(105, None)).await;
}

#[tokio::test]
async fn only_a_fresh_measured_value_strictly_above_the_threshold_can_pass() {
    use ConditionResult::{Estimated, Missing, NotAbove, Passed, Stale, Unavailable};
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, None, gated()).await.unwrap();
    publish_mixed_quality(&site, &producer).await;
    w.clock.store(950, Ordering::SeqCst);
    let unknown = Decision::Skip(Skip::Unknown);
    let below = Decision::Skip(Skip::ConditionFalse);
    let cases = [
        (1, Missing, unknown),
        (102, NotAbove(evidence(102, Evidence::Measured(30.))), below),
        (103, NotAbove(evidence(103, Evidence::Measured(29.))), below),
        (104, Estimated(evidence(104, Evidence::Unknown)), unknown),
        (105, Unavailable(evidence(105, Evidence::Unknown)), unknown),
        (167, Stale(evidence(106, Evidence::Measured(31.))), unknown),
        (
            260,
            Stale(Fact {
                at: at(200) - TimeDelta::nanoseconds(1),
                ..evidence(199, Evidence::Measured(85.))
            }),
            unknown,
        ),
        (
            106,
            Passed(evidence(106, Evidence::Measured(31.))),
            Decision::Notify,
        ),
    ];
    for (end, _, _) in cases {
        site.complete(200 + u128::try_from(end).unwrap(), end).await;
    }
    for (end, result, decision) in cases {
        let preview = api.preview(&w.other, RULE).await.unwrap();
        assert_eq!(preview.len(), 1);
        assert_eq!(preview[0].fact.at, at(end));
        assert_eq!(preview[0].condition, Some(result));
        assert_eq!(preview[0].decision, decision);
        runtime.reconcile().await.unwrap();
        let runs = api.history(&w.admin, RULE).await.unwrap();
        let run = runs.last().unwrap();
        assert_eq!(run.evaluation, preview[0]);
        assert_eq!(run.delivery.is_some(), decision == Decision::Notify);
    }
    site.publish(&producer, sample(1, Some(99.))).await;
    site.publish(&producer, sample(168, Some(99.))).await;
    assert_eq!(api.preview(&w.other, RULE).await.unwrap(), []);
    runtime.reconcile().await.unwrap();
    assert_eq!(api.history(&w.admin, RULE).await.unwrap().len(), 8);
    assert_eq!(
        w.sent().iter().map(|f| f.id).collect::<Vec<_>>(),
        [FactId(id(306))]
    );
}

#[tokio::test]
async fn sustained_reading_tests_the_shelf_once_and_never_rearms_from_humidity() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let release = Installation::new(ReleaseProduct::Filament);
    let runtime = site.open(&release).await;
    let rule = Rule {
        condition: Some(SHELF),
        ..rule(2)
    };
    runtime
        .rules()
        .save(&w.admin, RULE, None, rule)
        .await
        .unwrap();
    w.sample(1, Some(55.)).await;
    assert_eq!(runtime.reconcile().await, Ok(Some(at(3))));
    drop(runtime);
    site.publish(&producer, sample(3, Some(30.))).await;
    w.sample(3, Some(60.)).await;
    let runtime = site.open(&release).await;
    let api = runtime.rules();
    let first = api.preview(&w.admin, RULE).await.unwrap();
    assert_eq!(first[0].decision, Decision::Skip(Skip::ConditionFalse));
    assert_eq!(first[0].since, Some(at(1)));
    assert_eq!(api.list(&w.admin).await.unwrap()[0].deadline, Some(at(3)));
    assert_eq!(runtime.reconcile().await, Ok(None));
    site.publish(&producer, sample(4, Some(99.))).await;
    assert_eq!(api.preview(&w.admin, RULE).await.unwrap(), []);
    w.sample(4, Some(77.)).await;
    runtime.reconcile().await.unwrap();
    let runs = api.history(&w.other, RULE).await.unwrap();
    assert_eq!(runs[1].evaluation, first[0]);
    assert_eq!(
        runs[2].evaluation.decision,
        Decision::Skip(Skip::AlreadyEvaluated)
    );
    assert_eq!(w.sent(), []);
    w.sample(5, None).await;
    w.sample(6, Some(77.)).await;
    w.sample(8, Some(80.)).await;
    runtime.reconcile().await.unwrap();
    assert_eq!(w.sent(), [evidence(8, Evidence::Measured(80.))]);
}

#[tokio::test]
async fn a_capture_outage_retries_only_the_affected_rule_and_does_not_consume_the_session() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let release = Installation::new(ReleaseProduct::Workshop);
    let runtime = site.open(&release).await;
    let saved = runtime
        .rules()
        .save(&w.admin, RULE, None, gated())
        .await
        .unwrap();
    runtime
        .rules()
        .save(&w.admin, DRYING, None, drying())
        .await
        .unwrap();
    drop(runtime);
    site.publish(&producer, sample(1, Some(61.))).await;
    site.finish_drying().await;
    let offline = site
        .open_with(&release, |config| config.capture = None)
        .await;
    let api = offline.rules();
    assert_eq!(
        api.preview(&w.other, RULE).await,
        Err(Problem::Unavailable.into())
    );
    offline.reconcile().await.unwrap();
    let statuses = api.list(&w.other).await.unwrap();
    assert_eq!(
        statuses[0],
        Status {
            problem: Some(Problem::Unavailable),
            ..saved
        }
    );
    assert_eq!(api.history(&w.other, RULE).await.unwrap(), []);
    assert_eq!(
        w.sent(),
        [api.history(&w.other, DRYING).await.unwrap()[0]
            .evaluation
            .fact]
    );
    drop(offline);
    let runtime = site.open(&release).await;
    for _ in 0..2 {
        runtime.reconcile().await.unwrap();
    }
    let api = runtime.rules();
    assert_eq!(api.list(&w.admin).await.unwrap()[0], saved);
    let runs = api.history(&w.other, RULE).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].evaluation.decision, Decision::Notify);
    assert_eq!(w.sent().len(), 2);
}

#[tokio::test]
async fn replacing_the_condition_binding_does_not_transfer_the_pending_completion() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, None, gated()).await.unwrap();
    site.publish(&producer, sample(1, Some(64.))).await;
    site.finish_drying().await;
    {
        let _edit = w.edits.write().await;
        assert_eq!(
            seed!(
                &w.inventory,
                sqlx::query("update place_channels set revision=$1 where revision=$2")
                    .bind(id(74))
                    .bind(id(71))
            ),
            1
        );
    }
    assert_eq!(
        api.preview(&w.other, RULE).await,
        Err(Problem::Missing.into())
    );
    runtime.reconcile().await.unwrap();
    assert_eq!(
        api.list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert_eq!(api.history(&w.other, RULE).await.unwrap(), []);
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn changing_capture_cannot_silently_bridge_a_gap_or_arm_the_condition() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Filament))
        .await;
    let api = runtime.rules();
    let saved = api.save(&w.admin, RULE, None, gated()).await.unwrap();
    site.publish(&producer, sample(1, Some(67.))).await;
    site.finish_drying().await;
    for (time, policy, reason) in [
        (2, Sampling::Off, Problem::CaptureDisabled),
        (3, Sampling::OnChange, Problem::Insufficient),
        (4, Sampling::Full, Problem::Gap),
    ] {
        w.policy(policy, at(time)).await;
        assert_eq!(api.preview(&w.admin, RULE).await, Err(reason.into()));
        assert_eq!(
            api.save(&w.admin, RULE, Some(saved.revision), gated())
                .await,
            Err(reason.into())
        );
    }
    runtime.reconcile().await.unwrap();
    assert_eq!(
        api.list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    assert_eq!(api.history(&w.other, RULE).await.unwrap(), []);
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn cancelled_send_keeps_the_original_authority_and_protects_historical_evidence() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let release = Installation::new(ReleaseProduct::Workshop);
    let runtime = site.open(&release).await;
    let saved = runtime
        .rules()
        .save(&w.admin, RULE, None, gated())
        .await
        .unwrap();
    site.publish(&producer, sample(1, Some(74.))).await;
    site.finish_drying().await;
    w.mail.pause.store(true, Ordering::SeqCst);
    let mut send = Box::pin(runtime.reconcile());
    tokio::select! {
        result = &mut send => panic!("no attempt: {result:?}"),
        () = w.mail.started.notified() => (),
    }
    assert!(w.edits.try_write().is_err());
    assert!(site.delivery.target.try_write().is_err());
    assert_eq!(
        w.recorder
            .try_lock()
            .unwrap()
            .submit(&producer, sample(2, None))
            .await,
        Err(m::WriteError::Unavailable)
    );
    drop(send);
    drop(runtime);
    w.mail.pause.store(false, Ordering::SeqCst);
    let runtime = site.open(&release).await;
    let api = runtime.rules();
    runtime.reconcile().await.unwrap();
    let runs = api.history(&w.other, RULE).await.unwrap();
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    site.delivery.target.write().await.hidden = Some(SHELF.binding);
    assert_eq!(api.preview(&w.other, RULE).await, Err(Error::Forbidden));
    assert_eq!(api.list(&w.other).await, Err(Error::Forbidden));
    site.delivery.target.write().await.hidden = None;
    let next = api
        .save(&w.admin, RULE, Some(saved.revision), drying())
        .await
        .unwrap();
    site.delivery.target.write().await.hidden = Some(SHELF.binding);
    assert_eq!(api.list(&w.other).await, Ok(vec![next]));
    assert_eq!(api.history(&w.other, RULE).await, Err(Error::Forbidden));
    runtime.reconcile().await.unwrap();
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}

async fn assert_original_positions(w: &Workshop) {
    use sqlx::{ConnectOptions, Connection};
    let query = "SELECT document FROM automation_rules WHERE id=$1";
    let document: String = match &w.servers {
        Some([_, _, rules]) => {
            let mut db = sqlx::PgConnection::connect(&rules.url).await.unwrap();
            sqlx::query_scalar(query)
                .bind(RULE.0)
                .fetch_one(&mut db)
                .await
                .unwrap()
        }
        None => {
            let mut db = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(w.path())
                .connect()
                .await
                .unwrap();
            sqlx::query_scalar(query)
                .bind(RULE.0)
                .fetch_one(&mut db)
                .await
                .unwrap()
        }
    };
    let state: serde_json::Value = serde_json::from_str(&document).unwrap();
    assert_eq!(state["checkpoint"]["position"], 0);
    assert_eq!(state["condition"]["position"], 0);
}

#[tokio::test]
async fn a_rebuilt_recorder_stops_the_pending_session_across_restarts_until_explicit_reenable() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let release = Installation::new(ReleaseProduct::Filament);
    let runtime = site.open(&release).await;
    let saved = runtime
        .rules()
        .save(&w.admin, RULE, None, gated())
        .await
        .unwrap();
    site.finish_drying().await;
    site.publish(&producer, sample(1, Some(44.))).await;
    drop(runtime);
    // No durable gap between instants. The new recorder still cannot attest
    // to the prior sampler's in-memory full-detail registration.
    let mut rebuilt = w
        .observations
        .recorder(Arc::new(w.identity.clone()), 4.try_into().unwrap())
        .await
        .unwrap();
    let next = rebuilt
        .register(
            humidity().scope.series,
            vec![humidity()],
            Phase::Idle,
            at(1) + TimeDelta::nanoseconds(1),
        )
        .await
        .unwrap();
    *w.recorder.lock().await = rebuilt;
    for _ in 0..2 {
        let runtime = site.open(&release).await;
        let api = runtime.rules();
        assert_eq!(api.preview(&w.admin, RULE).await, Err(Problem::Gap.into()));
        runtime.reconcile().await.unwrap();
        assert_eq!(
            api.list(&w.admin).await.unwrap()[0].problem,
            Some(Problem::Gap)
        );
        assert_eq!(api.history(&w.admin, RULE).await.unwrap(), []);
        assert_original_positions(w).await;
        assert_eq!(w.sent(), []);
    }
    let runtime = site.open(&release).await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, Some(saved.revision), gated())
        .await
        .unwrap();
    assert_eq!(api.preview(&w.admin, RULE).await.unwrap(), []);
    site.publish(&next, sample(2, Some(55.))).await;
    site.complete(53, 2).await;
    runtime.reconcile().await.unwrap();
    assert_eq!(
        w.sent().iter().map(|fact| fact.id).collect::<Vec<_>>(),
        [FactId(id(53))]
    );
}

#[tokio::test]
async fn enabling_after_a_coarse_window_cannot_inherit_its_favorable_reading() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    w.policy(Sampling::OnChange, at(1)).await;
    site.publish(&producer, sample(2, Some(91.))).await;
    w.policy(Sampling::Full, at(3)).await;
    w.recorder
        .lock()
        .await
        .register(
            humidity().scope.series,
            vec![humidity()],
            Phase::Idle,
            at(4),
        )
        .await
        .unwrap();
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Filament))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, None, gated()).await.unwrap();
    site.complete(52, 5).await;
    assert_eq!(api.preview(&w.other, RULE).await, Err(Problem::Gap.into()));
    runtime.reconcile().await.unwrap();
    assert_eq!(
        api.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_fully_covered_minute_without_a_reading_settles_and_leaves_the_next_session_live() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    site.publish(&producer, sample(1, Some(80.))).await;
    let producer = w
        .recorder
        .lock()
        .await
        .register(
            humidity().scope.series,
            vec![humidity()],
            Phase::Idle,
            at(2),
        )
        .await
        .unwrap();
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Filament))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, None, gated()).await.unwrap();
    site.complete(52, 62).await;
    site.publish(&producer, sample(63, Some(65.))).await;
    site.complete(53, 63).await;
    w.clock.store(70, Ordering::SeqCst);
    let preview = api.preview(&w.other, RULE).await.unwrap();
    assert_eq!(preview[0].decision, Decision::Skip(Skip::Unknown));
    assert_eq!(preview[0].condition, Some(ConditionResult::Missing));
    runtime.reconcile().await.unwrap();
    assert_eq!(w.sent(), []);
    runtime.reconcile().await.unwrap();
    let runs = api.history(&w.other, RULE).await.unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].evaluation, preview[0]);
    assert_eq!(runs[1].evaluation.fact.id, FactId(id(53)));
    assert_eq!(w.sent(), [runs[1].evaluation.fact]);
}

#[tokio::test]
async fn a_destination_change_between_preview_and_execution_cannot_inherit_a_pass() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let api = runtime.rules();
    api.save(&w.admin, RULE, None, gated()).await.unwrap();
    site.finish_drying().await;
    site.publish(&producer, sample(1, Some(67.))).await;
    assert_eq!(
        api.preview(&w.admin, RULE).await.unwrap()[0].decision,
        Decision::Notify
    );
    site.delivery.target.write().await.current.revision = DestinationRevision(id(89));
    runtime.reconcile().await.unwrap();
    assert_eq!(
        api.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert_eq!(api.history(&w.admin, RULE).await.unwrap(), []);
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_rule_cannot_take_a_condition_from_an_omitted_or_unauthorized_domain() {
    let site = Site::new().await;
    let producer = site.shelf().await;
    let w = &site.workshop;
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    let mixed = Rule {
        condition: Some(SHELF),
        ..job()
    };
    let saved = runtime
        .rules()
        .save(&w.admin, RULE, None, mixed)
        .await
        .unwrap();
    drop(runtime);
    let printers = site
        .open(&Installation::new(ReleaseProduct::Printers))
        .await;
    let api = printers.rules();
    assert_eq!(api.list(&w.admin).await.unwrap(), []);
    assert_eq!(
        api.preview(&w.admin, RULE).await,
        Err(Problem::Missing.into())
    );
    assert_eq!(
        api.history(&w.admin, RULE).await,
        Err(Problem::Missing.into())
    );
    assert_eq!(
        api.save(&w.admin, RULE, Some(saved.revision), job()).await,
        Err(Problem::Missing.into())
    );
    drop(printers);
    let runtime = site
        .open(&Installation::new(ReleaseProduct::Workshop))
        .await;
    site.publish(&producer, sample(1, Some(97.))).await;
    site.finish_job().await;
    prism3d::permissions::change(
        &w.people,
        &w.other_headers,
        w.enabler,
        0,
        prism3d::permissions::Grant::Suspended,
    )
    .await
    .unwrap();
    runtime.reconcile().await.unwrap();
    assert_eq!(
        runtime.rules().list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Revoked)
    );
    assert_eq!(w.sent(), []);
}
