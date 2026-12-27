//! Release wiring only. The example reader has no switch or dispatch port.

use std::{num::NonZeroU32, time::Duration};

use chrono::DateTime;
use futures::FutureExt;
use prism3d_contracts::{
    observations::measurements_v1::{
        BindingScope, Capability, Finite, MeasurementWriter, Observation, Quality, ReadError,
        ReadPurpose, Reading, ReplayError, ReplayReader, Resource, ResourceOwner, Series,
        WriteError, WriteOutcome, bind_producer, bind_reader,
    },
    snapshots_v1::History,
};
use prism3d_host::events::{Subscription, Topics, Wake};
use prism3d_observations::Observations;
use tokio::sync::broadcast;
use uuid::Uuid;

fn id<T: From<Uuid>>(n: u128) -> T {
    Uuid::from_u128(n).into()
}

fn scope() -> BindingScope {
    BindingScope {
        resource: Resource::Place(id(1)),
        revision: id(2),
        series: Series {
            source: id(3),
            generation: id(4),
            device: id(5),
            capability: Capability::Power,
            channel: id(6),
        },
        from: DateTime::UNIX_EPOCH,
        until: None,
    }
}

fn reading(n: u128, second: i64, reading: Reading) -> Observation {
    Observation {
        series: scope().series,
        id: id(n),
        observed_at: DateTime::from_timestamp_secs(second).unwrap(),
        reading,
    }
}

fn watts(value: f64) -> Reading {
    Reading::Available {
        value: Finite::new(value).unwrap(),
        quality: Quality::Measured,
        target: None,
    }
}

fn subscription(rx: broadcast::Receiver<Series>) -> Subscription {
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let grant = issuer.issue(scope(), ReadPurpose::Recovery).unwrap();
    Topics::new(rx, access).measurements(&grant).unwrap()
}

async fn open(dir: &tempfile::TempDir) -> Observations {
    let history = History {
        installation: id(20),
        timeline: id(21),
    };
    let owner = Observations::sqlite(&dir.path().join("owner.sqlite"), history)
        .await
        .unwrap();
    let series = scope().series;
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    owner
}

#[tokio::test]
async fn only_a_new_commit_wakes_the_reader() {
    let dir = tempfile::tempdir().unwrap();
    let owner = open(&dir).await;
    tokio::time::pause();
    test_support::without_auto_advance(check_publication(&owner))
        .await
        .expect("publication did not finish with the clock paused");
}

async fn check_publication(owner: &Observations) {
    let mut sub = subscription(owner.subscribe());
    let (permit, access) = bind_producer(scope().series);
    let writer = owner.writer(access);
    assert_eq!(sub.wake().await, Wake::Startup);
    let input = reading(30, 12, watts(70.0));
    assert_eq!(
        writer.submit(&permit, input).await,
        Ok(WriteOutcome::Committed)
    );
    assert_eq!(sub.wake().now_or_never(), Some(Wake::Changed));
    assert_eq!(
        writer.submit(&permit, input).await,
        Ok(WriteOutcome::Duplicate)
    );
    assert_eq!(
        writer.submit(&permit, reading(30, 12, watts(0.0))).await,
        Err(WriteError::Conflict)
    );
    assert_eq!(sub.wake().now_or_never(), None);
}

#[tokio::test]
async fn a_missing_wake_recovers_the_outage_and_late_commit_from_the_owner_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let owner = open(&dir).await;
    tokio::time::pause();
    test_support::without_auto_advance(check_recovery(&owner))
        .await
        .expect("recovery did not finish with the clock paused");
}

async fn check_recovery(owner: &Observations) {
    let (permit, access) = bind_producer(scope().series);
    let writer = owner.writer(access);
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let reader = owner.reader(access);
    let grant = issuer.issue(scope(), ReadPurpose::Recovery).unwrap();
    // The fixture interrupts publication to the router, not owner commits.
    let (tx, rx) = broadcast::channel(1);
    let mut sub = subscription(rx);
    let mut hints = owner.subscribe();
    assert_eq!(sub.wake().await, Wake::Startup);
    let first = reading(31, 10, watts(100.0));
    writer.submit(&permit, first).await.unwrap();
    tx.send(hints.try_recv().unwrap()).unwrap();
    assert_eq!(sub.wake().now_or_never(), Some(Wake::Changed));
    let page = reader
        .catch_up(&grant, None, NonZeroU32::MIN)
        .await
        .unwrap();
    assert_eq!(page.inputs()[0].observation, first);
    let checkpoint = page.next();
    let outage = reading(32, 15, Reading::Unavailable);
    let late = reading(33, 12, watts(0.0));
    for input in [outage, late] {
        writer.submit(&permit, input).await.unwrap();
    }
    assert_eq!(sub.wake().now_or_never(), None);
    // Cross one deadline, allowing for Tokio's millisecond timer rounding.
    tokio::time::advance(Duration::from_secs(3)).await;
    assert_eq!(sub.wake().now_or_never(), Some(Wake::Periodic));
    let page = reader
        .catch_up(&grant, Some(checkpoint), NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(
        page.inputs()
            .iter()
            .map(|i| i.observation)
            .collect::<Vec<_>>(),
        [outage, late]
    );
    assert_eq!(page.next().position, 3);
    assert!(!page.more());
    // A wake never confers access to the input history.
    let (other, _) = bind_reader(ResourceOwner::Filament);
    let foreign = other.issue(scope(), ReadPurpose::Recovery).unwrap();
    assert_eq!(
        reader
            .catch_up(&foreign, Some(checkpoint), NonZeroU32::MAX)
            .await,
        Err(ReplayError::Read(ReadError::Forbidden))
    );
}
