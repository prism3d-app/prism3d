use super::*;
use chrono::TimeDelta;
use prism3d_observations::{AgeTier, GraphPolicy};
use tokio::sync::broadcast::error::TryRecvError;

fn window(start: u32, end: u32) -> TimeRange {
    TimeRange::new(at(start), at(end)).unwrap()
}

fn nanos(n: i64) -> TimeDelta {
    TimeDelta::nanoseconds(n)
}

fn schedule() -> GraphPolicy {
    GraphPolicy::new(
        vec![
            AgeTier {
                after: nanos(10),
                resolution: nanos(5),
            },
            AgeTier {
                after: nanos(20),
                resolution: nanos(10),
            },
        ],
        Some(nanos(30)),
    )
    .unwrap()
}

fn scope() -> BindingScope {
    BindingScope {
        resource: Resource::Machine(id(22)),
        from: at(0),
        until: Some(at(40)),
        ..place()
    }
}

fn sample(n: u32, value: f64, target: Option<f64>) -> Observation {
    Observation {
        reading: Reading::Available {
            value: Finite::new(value).unwrap(),
            target: target.and_then(Finite::new),
            quality: Quality::Measured,
        },
        ..reading(u128::from(n) + 1, n, value)
    }
}

fn data() -> [Observation; 10] {
    [
        sample(0, 1.0, Some(900.0)),
        sample(1, 2.0, Some(0.0)),
        sample(2, 3.0, None),
        sample(10, 42.0, Some(42.0)),
        sample(19, 52.0, None),
        sample(20, 10.0, None),
        sample(21, 20.0, Some(16.0)),
        sample(25, 50.0, None),
        sample(30, 60.0, None),
        sample(35, 80.0, Some(800.0)),
    ]
}

async fn record(db: &Fixture, rows: &[Observation]) {
    let owner = db.open(history()).await.unwrap();
    let s = series();
    owner.activate(s.source, None, s.generation).await.unwrap();
    let (grant, access) = bind_producer(s);
    let writer = owner.writer(access);
    for row in rows.iter().rev() {
        assert_eq!(
            writer.submit(&grant, *row).await,
            Ok(WriteOutcome::Committed)
        );
    }
}

fn mean(
    start: u32,
    end: u32,
    summary: Summary,
    resolution: Option<TimeDelta>,
    target: Option<f64>,
) -> HistoryPoint {
    HistoryPoint::Mean {
        over: window(start, end),
        summary,
        resolution,
        last_target: target.and_then(Finite::new),
    }
}

async fn weighted(db: &Fixture) {
    let rows = data();
    record(db, &rows).await;
    let owner = db.open(history()).await.unwrap();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(scope(), ReadPurpose::History).unwrap();
    let reader = owner.tiered_reader(access);
    let policy = schedule();
    let whole = window(0, 40);
    let aged = reader.at(&policy, at(40));
    let graph = aged.range(&grant, whole, NonZeroU32::MAX).await.unwrap();
    let coarse = Some(nanos(10));
    let fine = Some(nanos(5));
    assert_eq!(graph.resolution, coarse);
    assert_eq!(graph.latest, Some(rows[9]));
    assert_eq!(graph.last_value, Finite::new(80.0));
    assert_eq!(graph.sum, Finite::new(320.0));
    assert!(graph.slice.gaps.is_empty());
    assert_eq!(graph.slice.summary, Some(stats(10, 1.0, 80.0, 32.0)));
    assert_eq!(
        graph.slice.points,
        [
            mean(0, 3, stats(3, 1.0, 3.0, 2.0), coarse, Some(0.0)),
            mean(10, 20, stats(2, 42.0, 52.0, 47.0), coarse, Some(42.0)),
            mean(20, 22, stats(2, 10.0, 20.0, 15.0), fine, Some(16.0)),
            HistoryPoint::Sample(rows[7]),
            HistoryPoint::Sample(rows[8]),
            HistoryPoint::Sample(rows[9]),
        ]
    );
    let reduced = aged
        .range(&grant, whole, NonZeroU32::new(2).unwrap())
        .await
        .unwrap();
    assert_eq!(
        reduced.slice.points,
        [
            mean(0, 22, stats(7, 1.0, 52.0, 130.0 / 7.0), None, Some(16.0)),
            mean(25, 36, stats(3, 50.0, 80.0, 190.0 / 3.0), None, Some(800.0)),
        ]
    );
    assert_eq!(reduced.slice.summary, graph.slice.summary);
    assert_eq!(reduced.sum, graph.sum);
    assert_eq!(reduced.resolution, coarse);

    // Combining two equal-width buckets must not erase the next intact tier.
    let mixed = aged
        .range(&grant, window(0, 25), NonZeroU32::new(2).unwrap())
        .await
        .unwrap();
    assert_eq!(mixed.resolution, coarse);
    assert_eq!(mixed.slice.summary, Some(stats(7, 1.0, 52.0, 130.0 / 7.0)));
    assert_eq!(
        mixed.slice.points,
        [
            mean(0, 20, stats(5, 1.0, 52.0, 20.0), None, Some(42.0)),
            mean(20, 22, stats(2, 10.0, 20.0, 15.0), fine, Some(16.0)),
        ]
    );
}

async fn clock(db: &Fixture) {
    let rows = data();
    record(db, &rows).await;
    let owner = db.open(history()).await.unwrap();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(scope(), ReadPurpose::History).unwrap();
    let reader = owner.tiered_reader(access);
    let policy = schedule();
    let whole = window(0, 40);
    // At 32 the 12ns and 22ns age boundaries bisect aligned buckets.
    let split = reader
        .at(&policy, at(32))
        .range(&grant, whole, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        split.slice.points[0],
        mean(0, 3, stats(3, 1.0, 3.0, 2.0), Some(nanos(10)), Some(0.0))
    );
    assert_eq!(
        split.slice.points[1..],
        rows[3..]
            .iter()
            .copied()
            .map(HistoryPoint::Sample)
            .collect::<Vec<_>>()
    );
    // Moving the clock back changes the view, not the indexed history.
    let recent = reader
        .at(&policy, at(10))
        .range(&grant, whole, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(recent.resolution, None);
    assert_eq!(recent.slice.points, rows.map(HistoryPoint::Sample));
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(scope(), ReadPurpose::History).unwrap();
    let raw = owner
        .reader(access)
        .range(&grant, whole, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(raw, recent.slice);
}

async fn edges(db: &Fixture) {
    let rows = data();
    record(db, &rows).await;
    let owner = db.open(history()).await.unwrap();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = owner.tiered_reader(access);
    let policy = schedule();
    let aged = reader.at(&policy, at(60));
    let narrow = BindingScope {
        from: at(1),
        until: Some(at(35)),
        ..scope()
    };
    let range = window(1, 35);
    let coarse = Some(nanos(10));
    let total = stats(8, 2.0, 60.0, 239.0 / 8.0);
    for binding in [scope(), narrow] {
        let grant = issuer.issue(binding, ReadPurpose::History).unwrap();
        let graph = aged.range(&grant, range, NonZeroU32::MAX).await.unwrap();
        assert_eq!(
            graph.slice.points,
            [
                HistoryPoint::Sample(rows[1]),
                HistoryPoint::Sample(rows[2]),
                mean(10, 20, stats(2, 42.0, 52.0, 47.0), coarse, Some(42.0)),
                mean(20, 26, stats(3, 10.0, 50.0, 80.0 / 3.0), coarse, Some(16.0)),
                HistoryPoint::Sample(rows[8]),
            ]
        );
        assert_eq!(graph.slice.summary, Some(total));
        assert_eq!(graph.sum, Finite::new(239.0));
        assert_eq!(graph.latest, Some(rows[8]));
        let small = aged.range(&grant, range, NonZeroU32::MIN).await.unwrap();
        assert_eq!(small.slice.points, [mean(1, 31, total, None, Some(16.0))]);
    }
    let grant = issuer.issue(narrow, ReadPurpose::History).unwrap();
    let partial = aged
        .range(&grant, window(10, 22), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        partial.slice.points,
        [
            mean(10, 20, stats(2, 42.0, 52.0, 47.0), coarse, Some(42.0)),
            HistoryPoint::Sample(rows[5]),
            HistoryPoint::Sample(rows[6]),
        ]
    );
    for outside in [window(0, 35), window(1, 36)] {
        assert_eq!(
            aged.range(&grant, outside, NonZeroU32::MAX).await,
            Err(ReadError::Forbidden)
        );
    }
    let (other, _) = bind_reader(ResourceOwner::Machines);
    for denied in [
        other.issue(narrow, ReadPurpose::History).unwrap(),
        issuer.issue(narrow, ReadPurpose::Recovery).unwrap(),
    ] {
        assert_eq!(
            aged.range(&denied, range, NonZeroU32::MAX).await,
            Err(ReadError::Forbidden)
        );
    }
}

async fn expiry(db: &Fixture) {
    let rows = data();
    record(db, &rows).await;
    let owner = db.open(history()).await.unwrap();
    let key = scope().into();
    let policy = schedule();
    let mut hints = owner.subscribe_expiry();
    let raw = GraphPolicy::new(vec![], None).unwrap();
    assert_eq!(raw.retention(), None);
    assert_eq!(
        owner.tick_expiry(key, &raw, DateTime::<Utc>::MAX_UTC).await,
        Ok(false)
    );
    assert_eq!(
        owner
            .tick_expiry(key, &policy, DateTime::<Utc>::MIN_UTC)
            .await,
        Ok(false)
    );
    assert_eq!(policy.retention(), Some(nanos(30)));
    assert_eq!(owner.tick_expiry(key, &policy, at(31)).await, Ok(true));
    assert_eq!(hints.try_recv(), Ok(key));
    for now in [at(31), at(30)] {
        assert_eq!(owner.tick_expiry(key, &policy, now).await, Ok(false));
    }
    assert_eq!(hints.try_recv(), Err(TryRecvError::Empty));
    drop(owner);
    let owner = db.open(history()).await.unwrap();
    verify_expiry(&owner, rows).await;
}

async fn verify_expiry(owner: &Observations, rows: [Observation; 10]) {
    let policy = schedule();
    let key = scope().into();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(scope(), ReadPurpose::History).unwrap();
    let reader = owner.tiered_reader(access);
    let aged = reader.at(&policy, at(60));
    let graph = aged
        .range(&grant, window(0, 10), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        graph.slice.gaps,
        [CoverageGap {
            over: window(0, 1),
            reason: GapReason::Expired
        }]
    );
    assert_eq!(
        graph.slice.points,
        [rows[1], rows[2]].map(HistoryPoint::Sample)
    );
    assert_eq!(graph.resolution, None);
    assert_eq!(graph.sum, Finite::new(5.0));
    let peer = issuer
        .issue(
            BindingScope {
                revision: id(77),
                ..scope()
            },
            ReadPurpose::History,
        )
        .unwrap();
    let graph = aged
        .range(&peer, window(0, 10), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_eq!(
        graph.slice.points,
        [mean(
            0,
            3,
            stats(3, 1.0, 3.0, 2.0),
            Some(nanos(10)),
            Some(0.0)
        )]
    );
    assert_eq!(graph.resolution, Some(nanos(10)));
    assert_eq!(owner.tick_expiry(key, &policy, at(70)).await, Ok(true));
    let expired = aged
        .range(&grant, window(0, 40), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_eq!(
        expired.slice.gaps,
        [CoverageGap {
            over: window(0, 40),
            reason: GapReason::Expired
        }]
    );
    assert_eq!(
        (expired.latest, expired.sum, expired.last_value),
        (None, None, None)
    );
    assert_eq!(reader.latest(&grant).await.unwrap().observation, None);
    assert_eq!(
        reader.latest(&peer).await.unwrap().observation,
        Some(rows[9])
    );
}

async fn retry(db: &Fixture) {
    let rows = data();
    record(db, &rows).await;
    let owner = db.open(history()).await.unwrap();
    let key = scope().into();
    let policy = schedule();
    let mut hints = owner.subscribe_expiry();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(scope(), ReadPurpose::History).unwrap();
    let reader = owner.tiered_reader(access);
    let aged = reader.at(&policy, at(50));
    db.change("alter table graph_retention rename to offline_retention")
        .await;
    assert_eq!(
        owner.tick_expiry(key, &policy, at(50)).await,
        Err(WriteError::Unavailable)
    );
    assert_eq!(hints.try_recv(), Err(TryRecvError::Empty));
    assert_eq!(
        aged.range(&grant, window(0, 40), NonZeroU32::MAX).await,
        Err(ReadError::Unavailable)
    );
    db.change("alter table offline_retention rename to graph_retention")
        .await;
    assert_eq!(owner.tick_expiry(key, &policy, at(50)).await, Ok(true));
    assert_eq!(hints.try_recv(), Ok(key));
    let graph = aged
        .range(&grant, window(0, 40), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        graph.slice.gaps,
        [CoverageGap {
            over: window(0, 20),
            reason: GapReason::Expired
        }]
    );
    assert_eq!(graph.sum, Finite::new(220.0));
}

async fn independent_channels(db: &Fixture) {
    ingest(db).await;
    let owner = db.open(history()).await.unwrap();
    let other = BindingScope {
        series: Series {
            channel: id(72),
            ..series()
        },
        ..place()
    };
    let shorter = GraphPolicy::new(vec![], Some(nanos(24))).unwrap();
    let longer = GraphPolicy::new(vec![], Some(nanos(35))).unwrap();
    let now = at(50);
    assert_eq!(
        owner.tick_expiry(other.into(), &shorter, now).await,
        Ok(true)
    );
    assert_eq!(
        owner.tick_expiry(place().into(), &longer, now).await,
        Ok(true)
    );
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let graph = owner.tiered_reader(access);
    let grant = issuer.issue(place(), ReadPurpose::History).unwrap();
    let view = graph
        .at(&longer, now)
        .range(&grant, window(10, 30), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        view.slice.gaps[0],
        CoverageGap {
            over: window(10, 15),
            reason: GapReason::Expired
        }
    );
    assert_eq!(view.last_value, Finite::new(90.0));
    let other_grant = issuer.issue(other, ReadPurpose::History).unwrap();
    assert_eq!(graph.latest(&other_grant).await.unwrap().observation, None);
    // Graph maintenance must not prune the shared detector journal.
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let recovery = issuer.issue(other, ReadPurpose::Recovery).unwrap();
    let raw = owner
        .reader(access)
        .catch_up(&recovery, None, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(raw.inputs().len(), 1);
    assert_eq!(
        raw.inputs()[0].observation,
        Observation {
            series: other.series,
            ..reading(11, 25, 1.0)
        }
    );
}

async fn outages(db: &Fixture) {
    let down = |n| Observation {
        reading: Reading::Unavailable,
        ..sample(n, 0.0, None)
    };
    let estimate = Observation {
        reading: Reading::Available {
            value: Finite::new(999.0).unwrap(),
            target: Finite::new(999.0),
            quality: Quality::Estimated,
        },
        ..sample(13, 0.0, None)
    };
    let rows = [
        sample(1, 2.0, None),
        sample(2, 6.0, Some(4.0)),
        down(7),
        sample(10, 8.0, None),
        sample(12, 16.0, None),
        estimate,
        sample(20, 4.0, Some(12.0)),
        sample(21, 12.0, None),
        down(30),
    ];
    record(db, &rows).await;
    let owner = db.open(history()).await.unwrap();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let grant = issuer.issue(scope(), ReadPurpose::History).unwrap();
    let reader = owner.tiered_reader(access);
    let policy = schedule();
    let aged = reader.at(&policy, at(60));
    let whole = window(0, 40);
    let full = aged.range(&grant, whole, NonZeroU32::MAX).await.unwrap();
    assert_eq!(
        full.slice.points[..6],
        rows[..6]
            .iter()
            .copied()
            .map(HistoryPoint::Sample)
            .collect::<Vec<_>>()
    );
    assert_eq!(full.resolution, Some(nanos(10)));
    let small = aged
        .range(&grant, whole, NonZeroU32::new(8).unwrap())
        .await
        .unwrap();
    assert_eq!(
        small.slice.gaps,
        [window(7, 10), window(30, 40)].map(|over| CoverageGap {
            over,
            reason: GapReason::Outage
        })
    );
    assert_eq!(
        small.slice.points,
        [
            mean(1, 3, stats(2, 2.0, 6.0, 4.0), None, Some(4.0)),
            HistoryPoint::Sample(down(7)),
            mean(10, 13, stats(2, 8.0, 16.0, 12.0), None, None),
            HistoryPoint::Sample(estimate),
            mean(
                20,
                22,
                stats(2, 4.0, 12.0, 8.0),
                Some(nanos(10)),
                Some(12.0)
            ),
            HistoryPoint::Sample(down(30)),
        ]
    );
    assert_eq!(small.latest, Some(down(30)));
    assert_eq!(small.last_value, Finite::new(12.0));
    assert_eq!(small.sum, Finite::new(48.0));
    assert_eq!(small.slice.summary, Some(stats(6, 2.0, 16.0, 8.0)));
    assert_eq!(
        aged.range(&grant, whole, NonZeroU32::new(7).unwrap()).await,
        Err(ReadError::PointBudget)
    );
}

both!(weighted, sqlite_weights_tiers, postgres_weights_tiers);
both!(
    clock,
    sqlite_uses_explicit_clock,
    postgres_uses_explicit_clock
);
both!(
    edges,
    sqlite_refuses_split_buckets,
    postgres_refuses_split_buckets
);
both!(expiry, sqlite_ticks_one_binding, postgres_ticks_one_binding);
both!(retry, sqlite_retries_tick, postgres_retries_tick);
both!(
    independent_channels,
    sqlite_ticks_each_channel_independently,
    postgres_ticks_each_channel_independently
);
both!(
    outages,
    sqlite_splits_tiers_at_outages,
    postgres_splits_tiers_at_outages
);
