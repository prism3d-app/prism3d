use super::*;
use prism3d_contracts::observations::measurements_v1::ReplayPage;
use prism3d_observations::{GraphBinding, GraphExpiry, PrinterRelease};

fn printer() -> Consumer {
    let mut graph = machine(1);
    graph.scope.series.capability = Capability::Temperature;
    graph
}

fn sample(t: i64) -> Observation {
    Observation {
        series: printer().scope.series,
        ..input(1, t)
    }
}

fn release(bindings: &[GraphBinding]) -> PrinterRelease<'_> {
    PrinterRelease {
        series: printer().scope.series,
        before: at(7),
        all_consumers: bindings,
    }
}

async fn begin(db: &Database, consumers: Vec<Consumer>) -> (Observations, Recorder, ProducerGrant) {
    let owner = db.open().await.unwrap();
    let s = consumers[0].scope.series;
    owner.activate(s.source, None, s.generation).await.unwrap();
    let (mut capture, admin) = recorder(&owner).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::History), Sampling::Full),
        ((Phase::Print, Purpose::History), Sampling::Full),
        ((Phase::Print, Purpose::Detector), Sampling::Full),
        ((Phase::Pause, Purpose::History), Sampling::Full),
        ((Phase::Pause, Purpose::Archive), Sampling::Full),
    ]);
    capture.apply(&admin, edit, at(0)).await.unwrap();
    let grant = capture
        .register(s, consumers, Phase::Idle, at(0))
        .await
        .unwrap();
    (owner, capture, grant)
}

async fn replace(owner: &Observations) {
    let s = printer().scope.series;
    owner
        .activate(s.source, Some(s.generation), id(100))
        .await
        .unwrap();
}

async fn fence(db: &Database) {
    let (owner, mut capture, grant) = begin(db, vec![printer()]).await;
    let bindings = [printer().scope.into()];
    let decision = release(&bindings);
    let s = decision.series;
    let old = sample(1);
    assert_eq!(capture.submit(&grant, old).await, Ok(Receipt::Committed));
    owner
        .expire_graph(bindings[0], GraphExpiry::Clear)
        .await
        .unwrap();
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::StaleSource)
    );
    assert_eq!(capture.submit(&grant, old).await, Ok(Receipt::Duplicate));
    let changed = Observation {
        reading: Reading::Unavailable,
        ..old
    };
    assert_eq!(
        capture.submit(&grant, changed).await,
        Err(WriteError::Conflict)
    );
    capture.retire(s, at(2)).await.unwrap();
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::StaleSource)
    );
    race_retirement(&owner, decision, old, changed).await;
    assert_eq!(db.count("select count(*) from observations").await, 0);
}

async fn race_retirement(
    owner: &Observations,
    decision: PrinterRelease<'_>,
    old: Observation,
    changed: Observation,
) {
    let s = decision.series;
    let (mut resumed, _) = recorder(owner).await;
    let grant = resumed
        .register(s, vec![printer()], Phase::Idle, at(3))
        .await
        .unwrap();
    assert_eq!(resumed.submit(&grant, old).await, Ok(Receipt::Duplicate));
    let ((), released) = tokio::join!(replace(owner), owner.reclaim_printer(decision));
    match released {
        Ok(1) => {}
        Err(WriteError::StaleSource) => assert_eq!(owner.reclaim_printer(decision).await, Ok(1)),
        other => panic!("invalid retirement race: {other:?}"),
    }
    assert_eq!(
        resumed.submit(&grant, old).await,
        Err(WriteError::StaleSource)
    );
    let (grant, access) = bind_producer(s);
    assert_eq!(
        owner.writer(access).submit(&grant, changed).await,
        Err(WriteError::StaleSource)
    );
    assert_eq!(
        owner.activate(s.source, Some(id(100)), s.generation).await,
        Err(WriteError::StaleSource)
    );
    assert_eq!(owner.reclaim_printer(decision).await, Ok(0));
}

async fn no_journal(db: &Database) {
    let (owner, _, _) = begin(db, vec![printer()]).await;
    let bindings = [printer().scope.into()];
    let decision = release(&bindings);
    let s = decision.series;
    replace(&owner).await;
    assert_eq!(owner.reclaim_printer(decision).await, Ok(0));
    let empty = Series {
        channel: id(88),
        ..s
    };
    let unused = GraphBinding {
        series: empty,
        ..bindings[0]
    };
    assert_eq!(
        owner
            .reclaim_printer(PrinterRelease {
                series: empty,
                all_consumers: &[unused],
                ..decision
            })
            .await,
        Ok(0)
    );
    assert_eq!(db.count("select count(*) from observation_series").await, 0);
}

async fn rebind(db: &Database) -> [GraphBinding; 2] {
    let (owner, mut capture, grant) = begin(db, vec![printer()]).await;
    assert_eq!(
        capture.submit(&grant, sample(1)).await,
        Ok(Receipt::Committed)
    );
    let mut next = printer();
    next.scope.revision = id(19);
    let [first, second] = [printer().scope.into(), next.scope.into()];
    owner.expire_graph(first, GraphExpiry::Clear).await.unwrap();
    capture
        .register(next.scope.series, vec![next], Phase::Idle, at(2))
        .await
        .unwrap();
    replace(&owner).await;
    [first, second]
}

async fn inventory(db: &Database) {
    let [first, second] = rebind(db).await;
    let owner = db.open().await.unwrap();
    let denied = Err(WriteError::Forbidden);
    let all = [first, second];
    let decision = release(&all);
    assert_eq!(owner.reclaim_printer(decision).await, denied);
    owner
        .expire_graph(second, GraphExpiry::Before(at(6)))
        .await
        .unwrap();
    assert_eq!(owner.reclaim_printer(decision).await, denied);
    owner
        .expire_graph(second, GraphExpiry::Before(at(7)))
        .await
        .unwrap();
    refuse_incomplete(&owner, first, second).await;
    assert_eq!(db.count("select count(*) from observations").await, 1);
    assert_eq!(
        owner.reclaim_printer(release(&[second, first])).await,
        Ok(1)
    );
    assert_eq!(db.count("select count(*) from observations").await, 0);
}

async fn refuse_incomplete(owner: &Observations, first: GraphBinding, second: GraphBinding) {
    let wrong = GraphBinding {
        revision: id(66),
        ..second
    };
    let other = GraphBinding {
        resource: Resource::Machine(id(44)),
        ..second
    };
    for incomplete in [
        &[][..],
        &[first],
        &[first, first],
        &[first, wrong],
        &[first, other],
        &[first; 65],
        &[GraphBinding {
            resource: Resource::Place(id(44)),
            ..first
        }],
    ] {
        assert_eq!(
            owner.reclaim_printer(release(incomplete)).await,
            Err(WriteError::Forbidden)
        );
    }
}

async fn shared(db: &Database) {
    let mut place = printer();
    place.scope.resource = Resource::Place(id(8));
    let shared = place.scope;
    let (owner, mut capture, grant) = begin(db, vec![printer(), place]).await;
    let input = sample(1);
    assert_eq!(capture.submit(&grant, input).await, Ok(Receipt::Committed));
    replace(&owner).await;
    let key = printer().scope.into();
    owner.expire_graph(key, GraphExpiry::Clear).await.unwrap();
    assert_eq!(
        owner.reclaim_printer(release(&[key])).await,
        Err(WriteError::Forbidden)
    );
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let grant = issuer.issue(shared, ReadPurpose::History).unwrap();
    assert_eq!(
        owner
            .reader(access)
            .latest(&grant)
            .await
            .unwrap()
            .observation,
        Some(input)
    );
    owner
        .expire_graph(shared.into(), GraphExpiry::Clear)
        .await
        .unwrap();
    assert_eq!(
        owner.reclaim_printer(release(&[key, shared.into()])).await,
        Err(WriteError::Forbidden)
    );
    assert_eq!(db.count("select count(*) from observations").await, 1);
}

async fn meter_is_not_a_printer(db: &Database) {
    let (owner, mut capture, grant) = begin(db, vec![machine(1)]).await;
    assert_eq!(
        capture.submit(&grant, input(1, 1)).await,
        Ok(Receipt::Committed)
    );
    replace(&owner).await;
    let binding = machine(1).scope.into();
    owner
        .expire_graph(binding, GraphExpiry::Clear)
        .await
        .unwrap();
    let bindings = [binding];
    let decision = PrinterRelease {
        series: meter(1),
        ..release(&bindings)
    };
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::Forbidden)
    );
    assert_eq!(db.count("select count(*) from observations").await, 1);
}

async fn lost_registration(db: &Database) {
    let (owner, mut capture, grant) = begin(db, vec![printer()]).await;
    assert_eq!(
        capture.submit(&grant, sample(1)).await,
        Ok(Receipt::Committed)
    );
    let bindings = [printer().scope.into()];
    let decision = release(&bindings);
    replace(&owner).await;
    db.change("delete from graph_retention").await;
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::Forbidden)
    );
    // A new Clear on exactly the right key is still not registration proof.
    owner
        .expire_graph(bindings[0], GraphExpiry::Clear)
        .await
        .unwrap();
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::Forbidden)
    );
    db.change("delete from observation_owner").await;
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::Unavailable)
    );
    assert_eq!(db.count("select count(*) from observations").await, 1);
}

async fn mixed(db: &Database) {
    let (owner, mut capture, grant) = begin(db, vec![printer()]).await;
    let bindings = [printer().scope.into()];
    let decision = release(&bindings);
    for (at_time, phase) in [
        (0, Phase::Idle),
        (2, Phase::Print),
        (4, Phase::Pause),
        (6, Phase::Idle),
    ] {
        capture
            .transition(&grant, decision.series, phase, at(at_time))
            .await
            .unwrap();
        assert_eq!(
            capture.submit(&grant, sample(at_time + 1)).await,
            Ok(Receipt::Committed)
        );
    }
    let late = Observation {
        observed_at: DateTime::from_timestamp(6, 999_999_999).unwrap(),
        ..sample(6)
    };
    assert_eq!(capture.submit(&grant, late).await, Ok(Receipt::Committed));
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let detector = BindingScope {
        from: at(2),
        until: Some(at(4)),
        ..printer().scope
    };
    let recovery = issuer.issue(detector, ReadPurpose::Recovery).unwrap();
    let page = owner
        .reader(access)
        .catch_up(&recovery, None, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(page.inputs()[0].observation, sample(3));
    assert_eq!(page.next().position, 1);
    owner
        .expire_graph(bindings[0], GraphExpiry::Before(at(7)))
        .await
        .unwrap();
    replace(&owner).await;
    assert_eq!(owner.reclaim_printer(decision).await, Ok(2));
    drop(capture);
    drop(owner);
    check_replay(db, decision, detector, page).await;
}

async fn check_replay(
    db: &Database,
    decision: PrinterRelease<'_>,
    detector: BindingScope,
    page: ReplayPage,
) {
    let owner = db.open().await.unwrap();
    assert_eq!(owner.reclaim_printer(decision).await, Ok(0));
    assert_eq!(db.count("select count(*) from observations").await, 3);
    let archive = "select count(*) from observations
                   where archive and position = 3 and observed_seconds = 5";
    assert_eq!(db.count(archive).await, 1);
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = owner.reader(access);
    let recovery = issuer.issue(detector, ReadPurpose::Recovery).unwrap();
    assert_eq!(
        reader.catch_up(&recovery, None, NonZeroU32::MAX).await,
        Ok(page)
    );
    check_floor(&owner).await;
    db.change("delete from observations where detector").await;
    assert_eq!(
        reader.catch_up(&recovery, None, NonZeroU32::MAX).await,
        Err(ReplayError::Gap)
    );
}

async fn check_floor(owner: &Observations) {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = owner.reader(access);
    let later = BindingScope {
        revision: id(55),
        ..printer().scope
    };
    let graph = issuer.issue(later, ReadPurpose::History).unwrap();
    let slice = reader
        .range(&graph, range(0, 8), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        slice.gaps,
        [CoverageGap {
            over: range(0, 7),
            reason: GapReason::Expired
        }]
    );
    assert_eq!(slice.points, [HistoryPoint::Sample(sample(7))]);
    assert_eq!(slice.summary.unwrap().count.get(), 1);
}

async fn rollback(db: &Database) {
    let (owner, mut capture, grant) = begin(db, vec![printer()]).await;
    for t in [1, 2] {
        assert_eq!(
            capture.submit(&grant, sample(t)).await,
            Ok(Receipt::Committed)
        );
    }
    let bindings = [printer().scope.into()];
    let decision = release(&bindings);
    owner
        .expire_graph(bindings[0], GraphExpiry::Clear)
        .await
        .unwrap();
    replace(&owner).await;
    // An invalid leap second in DELETE RETURNING must roll back both rows.
    db.change("update observations set nanos = 1000000000 where position = 2")
        .await;
    assert_eq!(
        owner.reclaim_printer(decision).await,
        Err(WriteError::Unavailable)
    );
    assert_eq!(db.count("select count(*) from observations").await, 2);
    let unchanged = "select count(*) from observation_series
                     where reclaimed = 0 and released_seconds is null";
    assert_eq!(db.count(unchanged).await, 1);
    db.change("update observations set nanos = 0 where position = 2")
        .await;
    let owner = db.open().await.unwrap();
    assert_eq!(owner.reclaim_printer(decision).await, Ok(2));
    assert_eq!(db.count("select count(*) from observations").await, 0);
}

async fn bounded(db: &Database) {
    let (owner, mut capture, grant) = begin(db, vec![printer()]).await;
    for n in 1..=515 {
        let row = Observation {
            id: id(n),
            ..sample(1)
        };
        assert_eq!(capture.submit(&grant, row).await, Ok(Receipt::Committed));
    }
    let bindings = [printer().scope.into()];
    let decision = release(&bindings);
    owner
        .expire_graph(bindings[0], GraphExpiry::Clear)
        .await
        .unwrap();
    replace(&owner).await;
    assert_eq!(owner.reclaim_printer(decision).await, Ok(512));
    assert_eq!(db.count("select count(*) from observations").await, 3);
    drop(capture);
    drop(owner);
    race_resume(db, decision).await;
}

async fn race_resume(db: &Database, decision: PrinterRelease<'_>) {
    let a = db.open().await.unwrap();
    let b = db.open().await.unwrap();
    let stale = PrinterRelease {
        before: at(2),
        ..decision
    };
    let (one, two) = tokio::join!(a.reclaim_printer(stale), b.reclaim_printer(stale));
    assert!(matches!((one.unwrap(), two.unwrap()), (3, 0) | (0, 3)));
    assert_eq!(db.count("select count(*) from observations").await, 0);
    assert_eq!(
        db.count("select reclaimed from observation_series").await,
        515
    );
    assert_eq!(
        db.count("select released_seconds from observation_series")
            .await,
        7
    );
}

both!(
    bounded,
    sqlite_resumes_bounded_batches,
    postgres_resumes_bounded_batches
);
both!(
    rollback,
    sqlite_rolls_back_reclaim,
    postgres_rolls_back_reclaim
);
both!(
    no_journal,
    sqlite_no_journal_no_release,
    postgres_no_journal_no_release
);
both!(
    fence,
    sqlite_fences_all_retries,
    postgres_fences_all_retries
);
both!(
    inventory,
    sqlite_requires_every_revision,
    postgres_requires_every_revision
);
both!(
    shared,
    sqlite_preserves_shared_temperature,
    postgres_preserves_shared_temperature
);
both!(
    meter_is_not_a_printer,
    sqlite_preserves_shared_meter,
    postgres_preserves_shared_meter
);
both!(
    lost_registration,
    sqlite_clear_is_not_registration,
    postgres_clear_is_not_registration
);
both!(
    mixed,
    sqlite_keeps_detector_and_archive,
    postgres_keeps_detector_and_archive
);
