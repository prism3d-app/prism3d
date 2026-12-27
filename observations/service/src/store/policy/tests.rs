//! Interrupt only the commit in the scoped task. The database and the
//! printer adapter are real; no global fault switch or timing assumptions.

use std::{num::NonZeroU32, pin::Pin, sync::Arc};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::identity_v1::{
        Action, Admission, AdmissionTarget, Caller, Identity, IdentityError, bind_caller_audience,
    },
    observations::{
        capture_v1::{Administration, Consumer, Phase, PolicyError, Purpose, Sampling, Settings},
        measurements_v1::{
            BindingScope, Capability, Finite, HistoryIssuer, Quality, ReadPurpose, Reading,
            Resource, ResourceOwner, TimeRange, WriteError, bind_reader,
        },
        printer_v1::{Input, PrinterGraphs, series},
    },
    snapshots_v1::History,
};
use uuid::Uuid;

use crate::{
    GraphPolicy, Observations, PrinterHistory,
    capture::{CaptureError, administration},
};

tokio::task_local! {
    pub(super) static LOST_REPLY: bool;
}

mod detector;

struct Admin;
type Decision<'a> = Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>>;

impl Identity for Admin {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Decision<'a> {
        Box::pin(async { Err(IdentityError::NotAdmitted) })
    }

    fn authorize<'a>(&'a self, _: &'a Caller, action: Action) -> Decision<'a> {
        assert_eq!(action, Action::Administer);
        Box::pin(async { Ok(Admission::Profile(Uuid::from_u128(42).into())) })
    }
}

fn at(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(second, 0).unwrap()
}

fn input(printer: u128, second: i64, value: f64) -> Input {
    let machine = Uuid::from_u128(printer).into();
    let revision = Uuid::from_u128(printer + 10).into();
    Input {
        scope: BindingScope {
            resource: Resource::Machine(machine),
            revision,
            series: series(
                machine,
                revision,
                Capability::Temperature,
                Uuid::nil().into(),
            ),
            from: at(0),
            until: None,
        },
        at: at(second),
        id: Uuid::from_u128(second.try_into().unwrap()).into(),
        phase: Some(Phase::Print),
        reading: Some(Reading::Available {
            value: Finite::new(value).unwrap(),
            quality: Quality::Measured,
            target: None,
        }),
    }
}

async fn lost_policy_reply(port: &PrinterHistory) {
    let caller = bind_caller_audience().0.issue(());
    let mut edit = port.settings(&caller).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Print, Purpose::History), Sampling::OnChange);
    let result = LOST_REPLY
        .scope(true, port.apply(&caller, edit.clone(), at(0)))
        .await;
    assert_eq!(result, Err(CaptureError::Write(WriteError::Unavailable)));
    assert_eq!(
        port.settings(&caller).await.unwrap().configuration,
        edit.configuration
    );
}

async fn lost_input_reply(owner: &Observations, port: &PrinterHistory) {
    assert_eq!(port.observe(input(1, 1, 40.0)).await, Ok(true));
    assert_eq!(port.observe(input(2, 1, 80.0)).await, Ok(true));
    let mut notices = owner.subscribe();
    let lost = input(1, 2, 41.0);
    let failed = LOST_REPLY.scope(true, port.observe(lost)).await;
    assert_eq!(failed, Err(WriteError::Unavailable));
    // Another printer immediately records and the exact old receipt is
    // recovered, not reinserted under the next poll's identity.
    let next = input(2, 3, 82.0);
    assert_eq!(port.observe(next).await, Ok(true));
    assert_eq!(notices.try_recv(), Ok(lost.scope.series));
    assert_eq!(notices.try_recv(), Ok(next.scope.series));
    assert_eq!(port.observe(lost).await, Ok(true));
    assert_eq!(port.observe(input(1, 4, 41.0)).await, Ok(false));
}

async fn rolled_back(port: &PrinterHistory, issuer: &HistoryIssuer) {
    let rejected = input(1, 5, 42.0);
    let failed = LOST_REPLY.scope(false, port.observe(rejected)).await;
    assert_eq!(failed, Err(WriteError::Unavailable));
    assert_eq!(port.observe(rejected).await, Ok(true));
    let grant = issuer.issue(rejected.scope, ReadPurpose::History).unwrap();
    let graph = port
        .graph(
            &grant,
            TimeRange::new(at(0), at(6)).unwrap(),
            NonZeroU32::new(6).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(graph.slice.summary.unwrap().count.get(), 3);
    assert_eq!(graph.latest.unwrap().id, rejected.id);
}

async fn lost_reply(owner: Observations) {
    let owner = Arc::new(owner);
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let port = owner
        .printer_history(
            access,
            Arc::new(Admin),
            1.try_into().unwrap(),
            GraphPolicy::new(vec![], None).unwrap(),
        )
        .await
        .unwrap();
    lost_policy_reply(&port).await;
    lost_input_reply(&owner, &port).await;
    rolled_back(&port, &issuer).await;
    let failed = LOST_REPLY
        .scope(true, port.observe(input(1, 7, 43.0)))
        .await;
    assert_eq!(failed, Err(WriteError::Unavailable));
    port.retire(input(1, 7, 43.0).scope, at(8)).await.unwrap();
    assert_eq!(port.observe(input(2, 9, 83.0)).await, Ok(true));
}

fn history() -> History {
    History {
        installation: Uuid::from_u128(10).into(),
        timeline: Uuid::from_u128(11).into(),
    }
}

async fn uncertain_save(settings: &dyn Administration, caller: &Caller) -> Settings {
    let mut edit = settings.inspect(caller, None).await.unwrap().settings;
    edit.configuration
        .workshop
        .insert((Phase::Print, Purpose::History), Sampling::Full);
    for committed in [false, true] {
        let result = LOST_REPLY
            .scope(committed, settings.save(caller, edit.clone()))
            .await;
        assert_eq!(result, Err(PolicyError::Unavailable));
        if !committed {
            let view = settings.inspect(caller, None).await.unwrap();
            assert_eq!(view.settings.revision, edit.revision);
            assert_eq!(view.channels.len(), 1);
        }
    }
    assert!(matches!(
        settings.inspect(caller, None).await,
        Err(PolicyError::Unavailable)
    ));
    assert_eq!(
        settings.save(caller, edit.clone()).await,
        Err(PolicyError::Unavailable)
    );
    edit
}

#[tokio::test]
async fn standalone_inspection_leaves_a_lost_commit_for_the_producer_to_rebind() {
    let dir = tempfile::tempdir().unwrap();
    let owner = Observations::sqlite(&dir.path().join("standalone.db"), history())
        .await
        .unwrap();
    let scope = input(1, 1, 40.0).scope;
    let series = scope.series;
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let identity = Arc::new(Admin);
    let caller = bind_caller_audience().0.issue(());
    let open = || owner.recorder(identity.clone(), 1.try_into().unwrap());
    let mut recorder = open().await.unwrap();
    let binding = Consumer {
        scope,
        requirements: Vec::new(),
    };
    let grant = recorder
        .register(series, vec![binding.clone()], Phase::Idle, at(0))
        .await
        .unwrap();
    let shared = Arc::new(tokio::sync::Mutex::new(recorder));
    let settings = administration(shared.clone());
    let edit = uncertain_save(settings.as_ref(), &caller).await;
    let now = Utc::now();
    let mut current = shared.lock().await;
    assert_eq!(
        current.transition(&grant, series, Phase::Print, now).await,
        Err(WriteError::Conflict)
    );
    let mut fresh = open().await.unwrap();
    fresh
        .register(series, vec![binding], Phase::Print, now)
        .await
        .unwrap();
    *current = fresh;
    drop(current);
    let view = settings.inspect(&caller, None).await.unwrap();
    assert_eq!(view.settings.configuration, edit.configuration);
    assert_eq!(view.channels.len(), 1);
}

#[tokio::test]
async fn sqlite_lost_commit_does_not_stop_other_printers_or_retirement() {
    let dir = tempfile::tempdir().unwrap();
    lost_reply(
        Observations::sqlite(&dir.path().join("observations.db"), history())
            .await
            .unwrap(),
    )
    .await;
}

#[tokio::test]
async fn postgres_lost_commit_does_not_stop_other_printers_or_retirement() {
    let db = test_support::postgres().await;
    lost_reply(Observations::postgres(&db.url, history()).await.unwrap()).await;
}
