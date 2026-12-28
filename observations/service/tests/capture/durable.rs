use super::host::recorder;
use super::*;
use prism3d_contracts::{
    observations::{
        capture_v1::recovery::{Access, Error, Recovery},
        measurements_v1::{
            CoverageGap, GapReason, HistoryIssuer, HistoryPoint, HistoryReader, MeasurementWriter,
            ReadError, ReadPurpose, ReplayError, ReplayReader, ResourceOwner, TimeRange,
            bind_reader,
        },
    },
    snapshots_v1::History,
};
use prism3d_observations::{
    Observations, StartError,
    capture::{CaptureError, Receipt, Recorder},
};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};
use tokio::sync::broadcast::error::TryRecvError;

enum Database {
    Local(tempfile::TempDir),
    Server(test_support::Postgres),
}

impl Database {
    async fn open(&self) -> Result<Observations, StartError> {
        let history = History {
            installation: id(80),
            timeline: id(81),
        };
        match self {
            Self::Local(dir) => Observations::sqlite(&dir.path().join("capture.db"), history).await,
            Self::Server(db) => Observations::postgres(&db.url, history).await,
        }
    }

    async fn change(&self, sql: &'static str) {
        match self {
            Self::Local(dir) => {
                let mut conn = SqliteConnectOptions::new()
                    .filename(dir.path().join("capture.db"))
                    .connect()
                    .await
                    .unwrap();
                sqlx::query(sql).execute(&mut conn).await.unwrap();
            }
            Self::Server(db) => {
                sqlx::query(sql).execute(&db.pool).await.unwrap();
            }
        }
    }

    async fn count(&self, sql: &'static str) -> i64 {
        match self {
            Self::Local(dir) => {
                let mut conn = SqliteConnectOptions::new()
                    .filename(dir.path().join("capture.db"))
                    .connect()
                    .await
                    .unwrap();
                sqlx::query_scalar(sql).fetch_one(&mut conn).await.unwrap()
            }
            Self::Server(db) => sqlx::query_scalar(sql).fetch_one(&db.pool).await.unwrap(),
        }
    }
}

async fn start(db: &Database) -> (Observations, Recorder, Caller, ProducerGrant) {
    let owner = db.open().await.unwrap();
    let s = meter(1);
    owner.activate(s.source, None, s.generation).await.unwrap();
    let (mut recorder, admin) = recorder(&owner).await;
    let grant = recorder
        .register(s, vec![machine(1)], Phase::Idle, at(0))
        .await
        .unwrap();
    (owner, recorder, admin, grant)
}

fn range(start: i64, end: i64) -> TimeRange {
    TimeRange::new(at(start), at(end)).unwrap()
}

async fn restart(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let mut notices = owner.subscribe();
    let s = meter(1);
    let config = install_profile(&mut capture, &admin).await;
    record_destinations(db, &mut capture, &grant, &mut notices).await;
    drop(capture);
    drop(owner);
    let owner = db.open().await.unwrap();
    let (mut restored, admin) = recorder(&owner).await;
    assert_eq!(
        restored
            .policy()
            .settings(&admin)
            .await
            .unwrap()
            .configuration,
        config
    );
    assert_eq!(
        restored.submit(&grant, input(1, 6)).await,
        Err(WriteError::Forbidden)
    );
    let fresh = restored
        .register(s, vec![machine(1)], Phase::Print, at(6))
        .await
        .unwrap();
    assert_eq!(
        restored.submit(&fresh, input(1, 5)).await,
        Ok(Receipt::Duplicate)
    );
    assert_eq!(
        restored.submit(&fresh, input(1, 1)).await,
        Ok(Receipt::Transient)
    );
    check_destinations(&owner).await;
}

async fn off(db: &Database) {
    let (owner, mut capture, _, grant) = start(db).await;
    let mut notices = owner.subscribe();
    assert_eq!(
        capture.submit(&grant, input(1, 1)).await,
        Ok(Receipt::Transient)
    );
    assert_eq!(db.count("select count(*) from observations").await, 0);
    assert_eq!(db.count("select count(*) from observation_series").await, 0);
    assert_eq!(notices.try_recv(), Err(TryRecvError::Empty));
    assert_eq!(
        capture
            .transition(&grant, meter(1), Phase::Print, at(-1))
            .await,
        Err(WriteError::Conflict)
    );
    assert_eq!(
        capture.retire(meter(1), at(-1)).await,
        Err(WriteError::Conflict)
    );
    let (legacy, access) = bind_producer(meter(1));
    assert_eq!(
        owner.writer(access).submit(&legacy, input(1, 10)).await,
        Err(WriteError::Forbidden)
    );
}

async fn interrupted(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::History), Sampling::Full);
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::Detector), Sampling::Full);
    capture.apply(&admin, edit, at(1)).await.unwrap();
    let outage = Observation {
        reading: Reading::Unavailable,
        ..input(1, 3)
    };
    assert_eq!(capture.submit(&grant, outage).await, Ok(Receipt::Committed));
    drop(capture);
    drop(owner);

    let owner = db.open().await.unwrap();
    let (mut resumed, _) = recorder(&owner).await;
    let s = meter(1);
    assert!(matches!(
        resumed
            .register(s, vec![machine(1)], Phase::Idle, at(2))
            .await,
        Err(WriteError::Conflict)
    ));
    let grant = resumed
        .register(s, vec![machine(1)], Phase::Idle, at(10))
        .await
        .unwrap();
    assert_eq!(
        resumed.submit(&grant, input(1, 11)).await,
        Ok(Receipt::Committed)
    );
    check_restart_gap(&owner).await;
}

async fn check_restart_gap(owner: &Observations) {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = owner.reader(access);
    let graph = issuer
        .issue(machine(1).scope, ReadPurpose::History)
        .unwrap();
    let view = reader
        .range(&graph, range(4, 12), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        view.gaps,
        [CoverageGap {
            over: range(4, 10),
            reason: GapReason::Unknown
        }]
    );
    assert_eq!(view.points, [HistoryPoint::Sample(input(1, 11))]);
    let after = reader
        .range(&graph, range(10, 12), NonZeroU32::MIN)
        .await
        .unwrap();
    assert!(after.gaps.is_empty());
    assert_eq!(after.points, [HistoryPoint::Sample(input(1, 11))]);
    let detector = issuer
        .issue(machine(1).scope, ReadPurpose::Recovery)
        .unwrap();
    assert_eq!(
        reader.catch_up(&detector, None, NonZeroU32::MAX).await,
        Err(ReplayError::Gap)
    );
}

async fn stale_control(db: &Database) {
    let (owner, mut capture, _, grant) = start(db).await;
    capture
        .transition(&grant, meter(1), Phase::Pause, at(9))
        .await
        .unwrap();
    let (mut reopened, _) = recorder(&owner).await;
    assert!(matches!(
        reopened
            .register(meter(1), vec![machine(1)], Phase::Print, at(5))
            .await,
        Err(WriteError::Conflict)
    ));
    reopened
        .register(meter(1), vec![machine(1)], Phase::Print, at(10))
        .await
        .unwrap();
    assert_eq!(
        capture.submit(&grant, input(1, 11)).await,
        Err(WriteError::Conflict)
    );
    assert_eq!(db.count("select count(*) from observations").await, 0);
}

async fn invalid_policy(db: &Database) {
    let (owner, mut capture, admin, _) = start(db).await;
    let original = capture.policy().settings(&admin).await.unwrap();
    let mut edit = original.clone();
    edit.configuration.workshop = Preset::Diagnostics.schedule();
    db.change("alter table capture_windows rename to unavailable_windows")
        .await;
    assert_eq!(
        capture.apply(&admin, edit.clone(), at(2)).await,
        Err(CaptureError::Write(WriteError::Unavailable))
    );
    assert_eq!(capture.policy().settings(&admin).await.unwrap(), original);
    db.change("alter table unavailable_windows rename to capture_windows")
        .await;
    let (copy, other) = recorder(&owner).await;
    assert_eq!(
        copy.policy().settings(&other).await.unwrap().configuration,
        original.configuration
    );
    capture.apply(&admin, edit, at(2)).await.unwrap();
    assert_unreadable_policy(db, &owner).await;
}

async fn assert_unreadable_policy(db: &Database, owner: &Observations) {
    db.change("update capture_policy set configuration = '{}'")
        .await;
    let (_, audience) = bind_caller_audience();
    assert!(matches!(
        owner
            .recorder(Arc::new(Host(audience)), 2.try_into().unwrap())
            .await,
        Err(ReadError::Unavailable)
    ));
    db.change("drop table capture_windows").await;
    assert!(matches!(db.open().await, Err(StartError::DifferentHistory)));
}

async fn install_profile(
    capture: &mut Recorder,
    admin: &Caller,
) -> prism3d_contracts::observations::capture_v1::Configuration {
    let s = meter(1);
    let mut edit = capture.policy().settings(admin).await.unwrap();
    edit.configuration.profiles.insert(
        id(21),
        Profile {
            name: "Active".into(),
            schedule: Schedule::from([
                ((Phase::Print, Purpose::History), Sampling::Full),
                ((Phase::Idle, Purpose::Detector), Sampling::Full),
            ]),
        },
    );
    edit.configuration.assignments.insert(s.into(), id(21));
    edit.configuration.series.insert(
        s,
        Schedule::from([((Phase::Print, Purpose::Archive), Sampling::Full)]),
    );
    let config = edit.configuration.clone();
    capture.apply(admin, edit, at(2)).await.unwrap();
    config
}

async fn record_destinations(
    db: &Database,
    capture: &mut Recorder,
    grant: &ProducerGrant,
    notices: &mut tokio::sync::broadcast::Receiver<Series>,
) {
    let s = meter(1);
    assert_eq!(
        capture.submit(grant, input(1, 3)).await,
        Ok(Receipt::Committed)
    );
    assert_eq!(notices.try_recv(), Ok(s));
    capture
        .transition(grant, s, Phase::Print, at(4))
        .await
        .unwrap();
    assert_eq!(
        capture.submit(grant, input(1, 5)).await,
        Ok(Receipt::Committed)
    );
    assert_eq!(notices.try_recv(), Ok(s));
    assert_eq!(
        capture.submit(grant, input(1, 3)).await,
        Ok(Receipt::Duplicate)
    );
    assert_eq!(notices.try_recv(), Err(TryRecvError::Empty));
    let changed = Observation {
        reading: Reading::Unavailable,
        ..input(1, 3)
    };
    assert_eq!(
        capture.submit(grant, changed).await,
        Err(WriteError::Conflict)
    );
    assert_eq!(db.count("select count(*) from observations").await, 2);
    assert_eq!(
        db.count("select count(*) from observations where archive and graph and not detector")
            .await,
        1
    );
}

async fn check_destinations(owner: &Observations) {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = owner.reader(access);
    let scope = machine(1).scope;
    let grant = issuer.issue(scope, ReadPurpose::History).unwrap();
    let history = reader
        .range(&grant, range(0, 7), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(history.points, [HistoryPoint::Sample(input(1, 5))]);
    assert_eq!(
        history.gaps,
        [
            CoverageGap {
                over: range(0, 4),
                reason: GapReason::NotCaptured
            },
            CoverageGap {
                over: TimeRange::new(DateTime::from_timestamp(5, 1).unwrap(), at(6)).unwrap(),
                reason: GapReason::Unknown,
            },
        ]
    );
    assert_eq!(history.summary.unwrap().count.get(), 1);
    let detector = issuer.issue(scope, ReadPurpose::Recovery).unwrap();
    assert_eq!(
        reader.catch_up(&detector, None, NonZeroU32::MAX).await,
        Err(ReplayError::Gap)
    );
    let window = BindingScope {
        from: at(2),
        until: Some(at(4)),
        ..scope
    };
    let detector = issuer.issue(window, ReadPurpose::Recovery).unwrap();
    let page = reader
        .catch_up(&detector, None, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(page.next().position, 1);
    assert_eq!(page.inputs()[0].observation, input(1, 3));
    let graph = issuer.issue(window, ReadPurpose::History).unwrap();
    assert_eq!(reader.latest(&graph).await.unwrap().observation, None);
}

async fn silence(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::History), Sampling::Full);
    capture.apply(&admin, edit, at(1)).await.unwrap();
    let s = meter(1);
    for t in [2, 3] {
        assert_eq!(
            capture.submit(&grant, input(1, t)).await,
            Ok(Receipt::Committed)
        );
    }
    capture
        .transition(&grant, s, Phase::Pause, at(4))
        .await
        .unwrap();
    capture
        .transition(&grant, s, Phase::Idle, at(6))
        .await
        .unwrap();
    assert_eq!(
        capture.submit(&grant, input(1, 5)).await,
        Ok(Receipt::Transient)
    );
    for t in [7, 8] {
        assert_eq!(
            capture.submit(&grant, input(1, t)).await,
            Ok(Receipt::Committed)
        );
    }
    capture.retire(s, at(9)).await.unwrap();
    assert_eq!(
        capture.submit(&grant, input(1, 10)).await,
        Err(WriteError::Forbidden)
    );
    drop(capture);
    drop(owner);
    check_silent_gap(&db.open().await.unwrap()).await;
}

async fn check_silent_gap(owner: &Observations) {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer
        .issue(machine(1).scope, ReadPurpose::History)
        .unwrap();
    let reader = owner.reader(access);
    assert_eq!(
        reader
            .range(&grant, range(1, 9), NonZeroU32::new(2).unwrap())
            .await,
        Err(ReadError::PointBudget)
    );
    let slice = reader
        .range(&grant, range(1, 9), NonZeroU32::new(3).unwrap())
        .await
        .unwrap();
    assert_eq!(slice.summary.unwrap().count.get(), 4);
    assert_eq!(
        slice.gaps,
        [CoverageGap {
            over: range(4, 6),
            reason: GapReason::NotCaptured
        }]
    );
    assert_eq!(slice.points.len(), 2);
    tiered_silent_gap(owner).await;
}

async fn tiered_silent_gap(owner: &Observations) {
    use chrono::TimeDelta;
    use prism3d_observations::{AgeTier, GraphPolicy};

    let policy = GraphPolicy::new(
        vec![AgeTier {
            after: TimeDelta::zero(),
            resolution: TimeDelta::seconds(10),
        }],
        None,
    )
    .unwrap();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer
        .issue(machine(1).scope, ReadPurpose::History)
        .unwrap();
    let reader = owner.tiered_reader(access);
    let aged = reader.at(&policy, at(20));
    let graph = aged
        .range(&grant, range(0, 10), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(graph.resolution, None);
    assert_eq!(
        graph.slice.points,
        [2, 3, 7, 8].map(|t| HistoryPoint::Sample(input(1, t)))
    );
    assert_eq!(
        graph.slice.gaps,
        [range(0, 1), range(4, 6), range(9, 10)].map(|over| CoverageGap {
            over,
            reason: GapReason::NotCaptured
        })
    );
    assert_eq!(
        aged.range(&grant, range(0, 10), NonZeroU32::new(4).unwrap())
            .await,
        Err(ReadError::PointBudget)
    );
}

async fn stale(db: &Database) {
    let (owner, mut capture, admin, _) = start(db).await;
    let (mut other, second) = recorder(&owner).await;
    let stale = other.policy().settings(&second).await.unwrap();
    install_profile(&mut capture, &admin).await;
    assert_eq!(
        other.apply(&second, stale, at(3)).await,
        Err(CaptureError::Write(WriteError::Conflict))
    );
    let before = capture.policy().settings(&admin).await.unwrap();
    owner
        .activate(meter(1).source, Some(meter(1).generation), id(7))
        .await
        .unwrap();
    assert_eq!(
        capture.apply(&admin, before.clone(), at(5)).await,
        Err(CaptureError::Write(WriteError::StaleSource))
    );
    assert_eq!(capture.policy().settings(&admin).await.unwrap(), before);
}

async fn failure(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::History), Sampling::OnChange);
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::PreEvent), Sampling::Full);
    capture.apply(&admin, edit, at(1)).await.unwrap();
    let mut notices = owner.subscribe();
    db.change("alter table observations rename to offline")
        .await;
    assert_eq!(
        capture.submit(&grant, input(1, 2)).await,
        Err(WriteError::Unavailable)
    );
    assert_eq!(capture.policy().buffered(meter(1)).unwrap().count(), 0);
    assert_eq!(notices.try_recv(), Err(TryRecvError::Empty));
    db.change("alter table offline rename to observations")
        .await;
    verify_retry(&mut capture, &grant, &mut notices).await;
    assert_eq!(db.count("select count(*) from observations").await, 1);
}

async fn verify_retry(
    capture: &mut Recorder,
    grant: &ProducerGrant,
    notices: &mut tokio::sync::broadcast::Receiver<Series>,
) {
    assert_eq!(
        capture.submit(grant, input(1, 2)).await,
        Ok(Receipt::Committed)
    );
    assert_eq!(notices.try_recv(), Ok(meter(1)));
    assert_eq!(
        capture.submit(grant, input(1, 2)).await,
        Ok(Receipt::Duplicate)
    );
    assert_eq!(
        capture.submit(grant, input(1, 3)).await,
        Ok(Receipt::Transient)
    );
    assert_eq!(
        capture
            .policy()
            .buffered(meter(1))
            .unwrap()
            .copied()
            .collect::<Vec<_>>(),
        [input(1, 2), input(1, 3)]
    );
    assert_eq!(notices.try_recv(), Err(TryRecvError::Empty));
}

macro_rules! both {
    ($name:ident, $sqlite:ident, $pg:ident) => {
        #[tokio::test]
        async fn $sqlite() {
            $name(&Database::Local(tempfile::tempdir().unwrap())).await;
        }
        #[tokio::test]
        async fn $pg() {
            $name(&Database::Server(test_support::postgres().await)).await;
        }
    };
}
both!(restart, sqlite_restarts, postgres_restarts);
both!(
    off,
    sqlite_off_keeps_no_inputs,
    postgres_off_keeps_no_inputs
);
both!(
    invalid_policy,
    sqlite_policy_rollback,
    postgres_policy_rollback
);
both!(
    interrupted,
    sqlite_unknown_after_restart,
    postgres_unknown_after_restart
);
both!(silence, sqlite_keeps_silent_gap, postgres_keeps_silent_gap);
both!(failure, sqlite_retries, postgres_retries);
both!(
    stale_control,
    sqlite_fences_recorders,
    postgres_fences_recorders
);
both!(
    stale,
    sqlite_refuses_stale_edits,
    postgres_refuses_stale_edits
);

struct SharedMeter {
    recorder: Arc<tokio::sync::Mutex<Recorder>>,
    producer: ProducerGrant,
    admin: Caller,
    port: Arc<dyn Recovery>,
    issuer: HistoryIssuer,
    scope: BindingScope,
    other: BindingScope,
    requirement: Requirement,
}

impl SharedMeter {
    async fn read(
        &self,
    ) -> Result<prism3d_contracts::observations::capture_v1::recovery::Detector, Error> {
        let grant = self
            .issuer
            .issue(self.scope, ReadPurpose::Recovery)
            .unwrap();
        self.port
            .hold(&grant, self.requirement, Access::Background)
            .await
    }
}

async fn shared_meter(db: &Database) -> SharedMeter {
    let owner = db.open().await.unwrap();
    let series = meter(1);
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let (mut capture, admin) = recorder(&owner).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::Detector), Sampling::Full);
    capture.apply(&admin, edit, at(0)).await.unwrap();
    let mut bound = machine(1);
    bound.scope.from = at(2);
    let requirement = Requirement {
        rule: id(45),
        detail: Required::EveryReading,
    };
    bound.requirements.push(requirement);
    let other = BindingScope {
        resource: Resource::Machine(id(7)),
        ..machine(1).scope
    };
    let previous = Consumer {
        scope: other,
        requirements: vec![requirement],
    };
    let first = capture
        .register(series, vec![previous.clone()], Phase::Idle, at(0))
        .await
        .unwrap();
    capture.submit(&first, input(1, 1)).await.unwrap();
    let producer = capture
        .register(series, vec![previous, bound.clone()], Phase::Idle, at(2))
        .await
        .unwrap();
    for t in 2..=4 {
        capture.submit(&producer, input(1, t)).await.unwrap();
    }
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let recorder = Arc::new(tokio::sync::Mutex::new(capture));
    let port = prism3d_observations::capture::recovery(recorder.clone(), access);
    SharedMeter {
        recorder,
        producer,
        admin,
        port,
        issuer,
        scope: bound.scope,
        other,
        requirement,
    }
}

async fn assert_pinned(shared: &SharedMeter, capture: &mut Recorder) {
    let series = shared.scope.series;
    let grant = &shared.producer;
    let mut edit = capture.policy().settings(&shared.admin).await.unwrap();
    edit.configuration.workshop.clear();
    assert_eq!(
        capture.apply(&shared.admin, edit, at(5)).await,
        Err(CaptureError::Policy(PolicyError::Conflict))
    );
    assert_eq!(
        capture
            .register(series, vec![machine(1)], Phase::Idle, at(5))
            .await
            .err(),
        Some(WriteError::Unavailable)
    );
    assert_eq!(
        capture.retire(series, at(5)).await,
        Err(WriteError::Unavailable)
    );
    let (foreign, _) = bind_producer(series);
    assert_eq!(
        capture
            .transition(&foreign, series, Phase::Print, at(5))
            .await,
        Err(WriteError::Forbidden)
    );
    assert_eq!(
        capture.transition(grant, series, Phase::Print, at(5)).await,
        Err(WriteError::Unavailable)
    );
    assert_eq!(
        capture.submit(grant, input(1, 5)).await,
        Err(WriteError::Unavailable)
    );
}

async fn recovery_contention(db: &Database) {
    let shared = shared_meter(db).await;
    let held = shared.read().await.unwrap();
    let reader = held.reader.clone();
    let window = held.window;
    let tail = held.tail;
    drop(held);

    let mut capture = shared.recorder.try_lock().unwrap();
    assert_pinned(&shared, &mut capture).await;
    // A different device on the same source can start and advance a window.
    let other = capture
        .register(meter(2), vec![machine(2)], Phase::Idle, at(5))
        .await
        .unwrap();
    assert_eq!(
        capture.submit(&other, input(2, 6)).await,
        Ok(Receipt::Committed)
    );
    let proof = shared
        .issuer
        .issue(shared.scope, ReadPurpose::Recovery)
        .unwrap();
    let page = reader
        .catch_up(&proof, Some(tail), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_eq!(page.next(), tail);
    assert!(page.inputs().is_empty());
    drop(reader);

    let grant = &shared.producer;
    assert_eq!(
        capture.submit(grant, input(1, 5)).await,
        Ok(Receipt::Committed)
    );
    assert_eq!(
        capture.submit(grant, input(1, 5)).await,
        Ok(Receipt::Duplicate)
    );
    drop(capture);
    let after = shared.read().await.unwrap();
    assert_eq!(after.window, window);
    assert_eq!(after.tail.position, 4);
    let proof = shared
        .issuer
        .issue(shared.scope, ReadPurpose::Recovery)
        .unwrap();
    let page = after
        .reader
        .catch_up(&proof, Some(tail), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_eq!(page.next(), after.tail);
    assert_eq!(page.inputs()[0].observation, input(1, 5));
}

async fn recovery_busy(db: &Database) {
    let shared = shared_meter(db).await;
    let _producer = shared.recorder.lock().await;
    tokio::select! {
        biased;
        result = shared.read() => assert_eq!(
            result.err(),
            Some(Error::Replay(ReplayError::Read(ReadError::Unavailable)))
        ),
        () = std::future::ready(()) => panic!("background read queued behind the producer"),
    }
}

both!(
    recovery_busy,
    sqlite_refuses_to_queue_under_a_binding_hold,
    postgres_refuses_to_queue_under_a_binding_hold
);

both!(
    recovery_contention,
    sqlite_fences_only_the_held_series,
    postgres_fences_only_the_held_series
);

async fn recovery_proof(db: &Database) {
    let shared = shared_meter(db).await;
    let graph = shared
        .issuer
        .issue(shared.scope, ReadPurpose::History)
        .unwrap();
    let foreign = bind_reader(ResourceOwner::Machines)
        .0
        .issue(shared.scope, ReadPurpose::Recovery)
        .unwrap();
    for denied in [graph, foreign] {
        assert_eq!(
            shared
                .port
                .hold(&denied, shared.requirement, Access::Interactive)
                .await
                .err(),
            Some(Error::Replay(ReplayError::Read(ReadError::Forbidden)))
        );
    }
}

async fn recovery_scope(db: &Database) {
    let shared = shared_meter(db).await;
    let held = shared.read().await.unwrap();
    let other = shared
        .issuer
        .issue(shared.other, ReadPurpose::Recovery)
        .unwrap();
    assert_eq!(held.tail.position, 3);
    assert_eq!(held.tail.scope, shared.scope);
    assert_eq!(
        held.reader.catch_up(&other, None, NonZeroU32::MIN).await,
        Err(ReplayError::WrongScope)
    );
}

async fn recovery_expired(db: &Database) {
    let shared = shared_meter(db).await;
    db.change("update observation_series set replay_floor=3 where tail=4")
        .await;
    let held = shared.read().await.unwrap();
    let grant = shared
        .issuer
        .issue(shared.scope, ReadPurpose::Recovery)
        .unwrap();
    let expired = prism3d_contracts::observations::measurements_v1::Cursor {
        position: 1,
        ..held.tail
    };
    assert_eq!(
        held.reader
            .catch_up(&grant, Some(expired), NonZeroU32::MIN)
            .await,
        Err(ReplayError::Expired)
    );
}

async fn recovery_stale(db: &Database) {
    let shared = shared_meter(db).await;
    db.change("update capture_policy set epoch=epoch+1").await;
    assert_eq!(
        shared.read().await.err(),
        Some(Error::Replay(ReplayError::Read(ReadError::Unavailable)))
    );
}

both!(
    recovery_proof,
    sqlite_requires_recovery_proof,
    postgres_requires_recovery_proof
);
both!(
    recovery_expired,
    sqlite_reports_expired_cursor,
    postgres_reports_expired_cursor
);
both!(
    recovery_stale,
    sqlite_refuses_stale_detector,
    postgres_refuses_stale_detector
);
both!(
    recovery_scope,
    sqlite_scoped_detector,
    postgres_scoped_detector
);

mod reclaim;
mod sessions;
