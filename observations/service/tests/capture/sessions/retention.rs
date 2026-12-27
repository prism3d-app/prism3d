use super::*;
use chrono::TimeDelta;
use prism3d_contracts::observations::capture_v1::retention::{Buffer, Rule, Target};
use prism3d_observations::GraphPolicy;

fn settings(seconds: u16, count: u16) -> Rule {
    Rule {
        target: Target::Workshop,
        graph: Some(GraphPolicy::new(vec![], Some(TimeDelta::seconds(3))).unwrap()),
        pre_event: Some(Buffer {
            seconds: seconds.try_into().unwrap(),
            max_records: count.try_into().unwrap(),
        }),
    }
}

fn buffered(capture: &Recorder) -> Vec<Observation> {
    capture
        .policy()
        .buffered(meter(1))
        .unwrap()
        .copied()
        .collect()
}

async fn freeze(capture: &mut Recorder, admin: &Caller, grant: &ProducerGrant) -> Provisional {
    let mut edit = capture.policy().settings(admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::PreEvent), Sampling::Full),
        ((Phase::Idle, Purpose::History), Sampling::Full),
        ((Phase::Idle, Purpose::Detector), Sampling::Full),
        ((Phase::Idle, Purpose::Archive), Sampling::Full),
    ]);
    edit.configuration.retention = vec![settings(3, 2)].try_into().unwrap();
    capture.apply(admin, edit, at(1)).await.unwrap();
    for t in [2, 3, 4] {
        capture.submit(grant, input(1, t)).await.unwrap();
    }
    assert_eq!(buffered(capture), [input(1, 3), input(1, 4)]);
    // The event starts during silence. The authorized request covers both
    // readings, but only the one at the inclusive age boundary can be frozen.
    let request = ArchivePolicy {
        pre_event: Some(TimeDelta::seconds(4)),
        ..policy()
    };
    capture
        .provision(id(75), print(), at(7), &[machine(1).scope], request)
        .unwrap()
}

async fn prefix(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let token = freeze(&mut capture, &admin, &grant).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    capture.submit(&grant, input(1, 7)).await.unwrap();
    assert_eq!(buffered(&capture), [input(1, 4), input(1, 7)]);
    edit.configuration.retention = vec![settings(3, 1)].try_into().unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::History), Sampling::Off);
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::PreEvent), Sampling::Off);
    edit.revision = capture.apply(&admin, edit.clone(), at(8)).await.unwrap();
    assert_eq!(buffered(&capture), [input(1, 7)]);
    capture.submit(&grant, input(1, 8)).await.unwrap();
    assert_eq!(buffered(&capture), [input(1, 7)]);
    let binding = machine(1).scope.into();
    assert!(
        owner
            .tick_expiry(binding, &GraphPolicy::default(), at(9))
            .await
            .unwrap()
    );
    edit.configuration.retention = vec![Rule {
        graph: Some(GraphPolicy::default()),
        ..settings(10, 2)
    }]
    .try_into()
    .unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::History), Sampling::Full);
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::PreEvent), Sampling::Full);
    capture.apply(&admin, edit, at(9)).await.unwrap();
    capture.submit(&grant, input(1, 10)).await.unwrap();
    assert_eq!(buffered(&capture), [input(1, 7), input(1, 10)]);
    let stale = GraphPolicy::new(vec![], Some(TimeDelta::seconds(1))).unwrap();
    assert!(!owner.tick_expiry(binding, &stale, at(11)).await.unwrap());
    check_frozen(&capture, &token).await;
    independent_reads(&owner).await;
}

async fn check_frozen(capture: &Recorder, token: &Provisional) {
    let sealed = capture
        .seal(token, Some(Session::print(job())), Outcome::Failed, at(11))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rows(&sealed),
        [input(1, 4), input(1, 7), input(1, 8), input(1, 10)]
    );
    assert_eq!(
        sealed.plan().gaps,
        [Gap {
            over: range(3, 7),
            reason: Loss::Capacity
        }]
    );
}

async fn independent_reads(owner: &Observations) {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = owner.reader(access);
    let scope = machine(1).scope;
    let grant = issuer.issue(scope, ReadPurpose::History).unwrap();
    let graph = reader
        .range(&grant, range(1, 11), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        graph.points,
        [
            HistoryPoint::Sample(input(1, 7)),
            HistoryPoint::Sample(input(1, 10))
        ]
    );
    assert_eq!(
        graph.gaps,
        [
            CoverageGap {
                over: range(1, 6),
                reason: GapReason::Expired
            },
            CoverageGap {
                over: range(8, 9),
                reason: GapReason::NotCaptured
            }
        ]
    );
    let grant = issuer
        .issue(
            BindingScope {
                from: at(1),
                until: Some(at(11)),
                ..scope
            },
            ReadPurpose::Recovery,
        )
        .unwrap();
    let page = reader
        .catch_up(&grant, None, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        page.inputs()
            .iter()
            .map(|r| r.observation)
            .collect::<Vec<_>>(),
        [2, 3, 4, 7, 8, 10].map(|t| input(1, t))
    );
}

both!(
    prefix,
    sqlite_bounded_prefix_and_replay,
    postgres_bounded_prefix_and_replay
);

async fn resizing(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::PreEvent), Sampling::Full);
    edit.configuration.retention = vec![settings(4, 2)].try_into().unwrap();
    edit.revision = capture.apply(&admin, edit.clone(), at(1)).await.unwrap();
    for t in [6, 3, 2] {
        assert_eq!(
            capture.submit(&grant, input(1, t)).await,
            Ok(Receipt::Transient)
        );
    }
    assert_eq!(buffered(&capture), [input(1, 3), input(1, 2)]);
    edit.configuration.retention = vec![settings(2, 2)].try_into().unwrap();
    let mut stale = edit.clone();
    edit.revision = capture.apply(&admin, edit.clone(), at(6)).await.unwrap();
    assert!(buffered(&capture).is_empty());
    for t in [8, 7, 3] {
        capture.submit(&grant, input(1, t)).await.unwrap();
    }
    assert_eq!(buffered(&capture), [input(1, 8), input(1, 7)]);
    stale.configuration.retention = vec![settings(1, 1)].try_into().unwrap();
    assert_eq!(
        capture.apply(&admin, stale, at(9)).await,
        Err(CaptureError::Policy(PolicyError::Conflict))
    );
    assert_eq!(buffered(&capture), [input(1, 8), input(1, 7)]);
    edit.configuration.retention = vec![settings(10, 2)].try_into().unwrap();
    capture.apply(&admin, edit, at(10)).await.unwrap();
    // Widening cannot retain a middle eviction or reopen the expired span.
    capture.submit(&grant, input(1, 5)).await.unwrap();
    assert_eq!(buffered(&capture), [input(1, 8)]);
    drop(capture);
    after_restart(db, &owner).await;
}

async fn after_restart(db: &Database, owner: &Observations) {
    let (_, audience) = bind_caller_audience();
    assert!(matches!(
        owner
            .recorder(Arc::new(Host(audience)), std::num::NonZeroU16::MIN)
            .await,
        Err(ReadError::Unavailable)
    ));
    let fresh = db.open().await.unwrap();
    let (mut capture, _) = recorder(&fresh).await;
    let grant = capture
        .register(meter(1), vec![machine(1)], Phase::Idle, at(12))
        .await
        .unwrap();
    assert!(buffered(&capture).is_empty());
    for t in [13, 24] {
        capture.submit(&grant, input(1, t)).await.unwrap();
    }
    assert_eq!(buffered(&capture), [input(1, 24)]);
}

both!(
    resizing,
    sqlite_resizes_live_window,
    postgres_resizes_live_window
);
