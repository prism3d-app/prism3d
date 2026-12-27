use super::*;
use chrono::TimeDelta;
use prism3d_contracts::{
    observations::{
        capture_v1::retention::{Rule, Target},
        measurements_v1::{
            GapReason, HistoryIssuer, ReadError, ReadPurpose, ResourceOwner, TimeRange, bind_reader,
        },
        printer_v1::{Graph, Input, PrinterGraphs, series},
    },
    snapshots_v1::History,
};
use prism3d_observations::{AgeTier, GraphPolicy, Observations, PrinterHistory};

#[path = "printers/administration.rs"]
mod administration;

struct Fixture {
    port: Arc<PrinterHistory>,
    issuer: HistoryIssuer,
    admin: Caller,
    dir: tempfile::TempDir,
}

fn poll(second: i64) -> Input {
    let machine = id(5);
    let revision = id(6);
    Input {
        scope: BindingScope {
            resource: Resource::Machine(machine),
            revision,
            series: series(machine, revision, Capability::Temperature, id(7)),
            from: at(0),
            until: None,
        },
        at: at(second),
        id: id(second.try_into().unwrap()),
        phase: Some(Phase::Print),
        reading: Some(Reading::Available {
            value: Finite::new(220.0).unwrap(),
            target: Finite::new(0.0),
            quality: Quality::Measured,
        }),
    }
}

impl Fixture {
    async fn set_policy(&self, series: Series, policy: GraphPolicy, at: DateTime<Utc>) {
        let mut edit = self.port.settings(&self.admin).await.unwrap();
        edit.configuration.retention = vec![Rule {
            target: Target::Series(series.into()),
            graph: Some(policy),
            pre_event: None,
        }]
        .try_into()
        .unwrap();
        self.port.apply(&self.admin, edit, at).await.unwrap();
    }

    async fn new() -> Self {
        let (login, audience) = bind_caller_audience();
        let admin = login.issue(Ok::<(), IdentityError>(()));
        Self::with_identity(Arc::new(Host(audience)), admin).await
    }

    async fn with_identity(
        identity: Arc<dyn prism3d_contracts::host::identity_v1::Identity>,
        admin: Caller,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let history = History {
            installation: id(11),
            timeline: id(12),
        };
        let owner = Arc::new(
            Observations::sqlite(&dir.path().join("printer.db"), history)
                .await
                .unwrap(),
        );
        let (issuer, access) = bind_reader(ResourceOwner::Machines);
        let port = owner
            .printer_history(
                access,
                identity,
                2.try_into().unwrap(),
                GraphPolicy::new(vec![], None).unwrap(),
            )
            .await
            .unwrap();
        Self {
            port,
            issuer,
            admin,
            dir,
        }
    }

    async fn enable(&self) {
        let mut edit = self.port.settings(&self.admin).await.unwrap();
        edit.configuration
            .workshop
            .insert((Phase::Print, Purpose::History), Sampling::Full);
        edit.configuration
            .workshop
            .insert((Phase::Pause, Purpose::Detector), Sampling::Full);
        self.port.apply(&self.admin, edit, at(1)).await.unwrap();
    }

    async fn graph(&self, scope: BindingScope) -> Graph {
        let grant = self.issuer.issue(scope, ReadPurpose::History).unwrap();
        self.port
            .graph(
                &grant,
                TimeRange::new(at(0), at(100)).unwrap(),
                360.try_into().unwrap(),
            )
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn an_unreadable_generation_cannot_be_adopted_as_a_new_source() {
    use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};

    let f = Fixture::new().await;
    f.enable().await;
    let mut conn = SqliteConnectOptions::new()
        .filename(f.dir.path().join("printer.db"))
        .connect()
        .await
        .unwrap();
    sqlx::query("alter table observation_sources rename to unavailable")
        .execute(&mut conn)
        .await
        .unwrap();
    assert_eq!(f.port.observe(poll(2)).await, Err(WriteError::Unavailable));
    sqlx::query("alter table unavailable rename to observation_sources")
        .execute(&mut conn)
        .await
        .unwrap();
    assert_eq!(f.port.observe(poll(2)).await, Ok(true));
    assert_eq!(
        f.graph(poll(2).scope)
            .await
            .slice
            .summary
            .unwrap()
            .count
            .get(),
        1
    );
}

#[tokio::test]
async fn printer_notices_follow_only_graph_commits_and_preserve_outage_edges() {
    let f = Fixture::new().await;
    let mut input = poll(0);
    input.phase = None;
    assert_eq!(f.port.observe(input).await, Ok(false));
    assert_eq!(f.port.observe(poll(0)).await, Ok(false));
    f.enable().await;
    assert_eq!(f.port.observe(poll(2)).await, Ok(true));
    assert_eq!(f.port.observe(poll(2)).await, Ok(false));
    let lost = Input {
        phase: None,
        reading: Some(Reading::Unavailable),
        ..poll(3)
    };
    assert_eq!(f.port.observe(lost).await, Ok(true));
    assert_eq!(f.port.observe(poll(4)).await, Ok(true));
    let pause = Input {
        phase: Some(Phase::Pause),
        reading: None,
        ..poll(5)
    };
    assert_eq!(f.port.observe(pause).await, Ok(false));
    let detector = Input {
        phase: Some(Phase::Pause),
        ..poll(6)
    };
    assert_eq!(f.port.observe(detector).await, Ok(false));
    let graph = f.graph(input.scope).await;
    assert_eq!(graph.latest.unwrap().observed_at, at(4));
    assert_eq!(graph.slice.summary.unwrap().count.get(), 2);
    assert_eq!(
        graph
            .slice
            .gaps
            .iter()
            .map(|gap| (gap.reason, gap.over.start(), gap.over.end()))
            .collect::<Vec<_>>(),
        [
            (GapReason::NotCaptured, at(0), at(1)),
            (GapReason::Outage, at(3), at(4)),
            (GapReason::NotCaptured, at(5), at(100)),
        ]
    );
}

#[tokio::test]
async fn first_seen_and_exact_printer_namespace_are_not_controlled_by_a_sample() {
    let f = Fixture::new().await;
    let mut input = poll(2);
    assert_eq!(f.port.observe(input).await, Ok(false));
    input.scope.from = at(1);
    assert_eq!(f.port.observe(input).await, Err(WriteError::Forbidden));
    input.scope.from = at(3);
    assert_eq!(f.port.observe(input).await, Err(WriteError::Forbidden));
    input.scope = machine(1).scope;
    assert_eq!(f.port.observe(input).await, Err(WriteError::Forbidden));
    input.scope.resource = Resource::Place(id(4));
    assert_eq!(
        f.port.retire(input.scope, at(9)).await,
        Err(WriteError::Forbidden)
    );
    let (stranger, _) = bind_reader(ResourceOwner::Machines);
    let grant = stranger.issue(poll(2).scope, ReadPurpose::History).unwrap();
    let range = TimeRange::new(at(1), at(3)).unwrap();
    assert_eq!(
        f.port
            .graph(&grant, range, 5.try_into().unwrap())
            .await
            .unwrap_err(),
        ReadError::Forbidden
    );
}

#[tokio::test]
async fn a_failed_append_cannot_consume_an_already_committed_expiry_notice() {
    let f = Fixture::new().await;
    let policy = GraphPolicy::new(vec![], Some(TimeDelta::seconds(60))).unwrap();
    let scope = poll(2).scope;
    f.set_policy(scope.series, policy, at(0)).await;
    f.enable().await;
    assert_eq!(f.port.observe(poll(2)).await, Ok(true));
    // A changed retry fails after expiry has advanced to second 10.
    let retry = Input {
        id: poll(2).id,
        ..poll(70)
    };
    assert_eq!(f.port.observe(retry).await, Err(WriteError::Conflict));
    assert_eq!(f.graph(scope).await.slice.gaps[0].over.end(), at(10));
    let silent = Input {
        reading: None,
        ..poll(71)
    };
    assert_eq!(f.port.observe(silent).await, Ok(true));
    assert_eq!(f.port.observe(silent).await, Ok(false));
}

#[tokio::test]
async fn a_cold_offline_printer_expires_history_without_inventing_a_capture_phase() {
    let f = Fixture::new().await;
    let policy = GraphPolicy::new(vec![], Some(TimeDelta::seconds(30))).unwrap();
    let input = Input {
        phase: None,
        reading: Some(Reading::Unavailable),
        ..poll(70)
    };
    f.set_policy(input.scope.series, policy, at(0)).await;
    assert_eq!(f.port.observe(input).await, Ok(true));
    assert_eq!(f.port.observe(input).await, Ok(false));
    let graph = f.graph(input.scope).await;
    assert_eq!(graph.latest, None);
    assert_eq!(graph.slice.gaps.len(), 1);
    assert_eq!(graph.slice.gaps[0].reason, GapReason::Expired);
    assert_eq!(graph.slice.gaps[0].over.end(), at(40));
    f.port.retire(input.scope, at(80)).await.unwrap();
    assert_eq!(f.graph(input.scope).await.slice.gaps[0].over.end(), at(100));
}

#[tokio::test]
async fn an_unactivated_binding_can_retire_after_a_successor_starts() {
    let f = Fixture::new().await;
    f.enable().await;
    let old = poll(2);
    let mut replacement = poll(3);
    replacement.scope.series.generation = id(17);
    replacement.scope.revision = id(17);
    assert_eq!(f.port.observe(replacement).await, Ok(true));
    f.port.retire(old.scope, at(4)).await.unwrap();
    f.port.retire(old.scope, at(5)).await.unwrap();
    assert_eq!(
        f.graph(old.scope).await.slice.gaps[0].reason,
        GapReason::Expired
    );
    assert_eq!(
        f.graph(replacement.scope).await.latest.unwrap().id,
        replacement.id
    );
}

#[tokio::test]
async fn expiry_and_retirement_affect_only_the_approved_sensor_generation() {
    let f = Fixture::new().await;
    let scope = poll(0).scope;
    let tier = AgeTier {
        after: TimeDelta::seconds(10),
        resolution: TimeDelta::seconds(5),
    };
    let policy = GraphPolicy::new(vec![tier], Some(TimeDelta::seconds(60))).unwrap();
    f.set_policy(scope.series, policy, at(0)).await;
    f.enable().await;
    for sec in [2, 10, 11, 70, 71] {
        assert_eq!(f.port.observe(poll(sec)).await, Ok(true));
    }
    let graph = f.graph(scope).await;
    assert_eq!(graph.slice.gaps[0].reason, GapReason::Expired);
    assert_eq!(graph.slice.gaps[0].over.end(), at(10));
    assert_eq!(graph.slice.summary.unwrap().count.get(), 4);
    assert_eq!(graph.resolution, Some(TimeDelta::seconds(5)));

    check_shorter_horizon(&f, scope).await;
    let mut replacement = poll(75);
    replacement.scope.revision = id(18);
    replacement.scope.series.generation = id(18);
    assert_eq!(
        f.port.observe(replacement).await,
        Err(WriteError::StaleSource)
    );
    f.port.retire(scope, at(74)).await.unwrap();
    assert_eq!(f.port.observe(replacement).await, Ok(true));
    f.port.retire(scope, at(76)).await.unwrap();
    assert_eq!(f.port.observe(poll(77)).await, Err(WriteError::StaleSource));
    assert_eq!(f.graph(scope).await.slice.summary, None);
    assert_eq!(
        f.graph(replacement.scope).await.latest.unwrap().observed_at,
        at(75)
    );
}

async fn check_shorter_horizon(f: &Fixture, scope: BindingScope) {
    // A shorter horizon must not wait for the old one-minute throttle.
    // Removing the tiers switches to exact retained readings immediately.
    let raw = GraphPolicy::new(vec![], Some(TimeDelta::seconds(15))).unwrap();
    f.set_policy(scope.series, raw, at(72)).await;
    let graph = f.graph(scope).await;
    assert_eq!(graph.resolution, None);
    assert_eq!(graph.slice.points.len(), 4);
    let silent = Input {
        reading: None,
        ..poll(73)
    };
    assert_eq!(f.port.observe(silent).await, Ok(true));
    let graph = f.graph(scope).await;
    assert_eq!(graph.slice.gaps[0].over.end(), at(58));
    assert_eq!(graph.slice.summary.unwrap().count.get(), 2);
}
