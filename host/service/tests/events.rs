//! Release wiring only. The example reader has no switch or dispatch port.

use std::{num::NonZeroU32, time::Duration};

use chrono::DateTime;
use futures_util::FutureExt;
use prism3d_contracts::{
    observations::{
        dryer_inputs_v1::{
            DryerInputBinding, DryerInputScope, DryerReplayError, MeterBinding, bind_dryer_reader,
        },
        measurements_v1::{
            BindingScope, Capability, Finite, MeasurementWriter, Observation, Quality, ReadError,
            ReadPurpose, Reading, ReplayError, ReplayReader, Resource, ResourceOwner, Series,
            WriteError, WriteOutcome, bind_producer, bind_reader,
        },
    },
    snapshots_v1::History,
};
use prism3d_host::events::{Subscription, Topics, Wake};
use prism3d_observations::Observations;
use tokio::sync::{broadcast, watch};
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

#[tokio::test(start_paused = true)]
async fn closed_material_notices_leave_one_periodic_recovery_path() {
    let (tx, rx) = watch::channel(());
    let mut sub = Subscription::materials(rx);
    tx.send_replace(());
    tx.send_replace(());
    assert_eq!(sub.wake().await, Wake::Startup);
    assert_eq!(sub.wake().await, Wake::Changed);
    assert_eq!(sub.wake().now_or_never(), None);
    drop(tx);
    assert_eq!(sub.wake().await, Wake::Disconnected);
    assert_eq!(sub.wake().now_or_never(), None);
    tokio::time::advance(Duration::from_secs(20)).await;
    assert_eq!(sub.wake().await, Wake::Periodic);
    assert_eq!(sub.wake().now_or_never(), None);
}

#[tokio::test(start_paused = true)]
async fn only_the_registered_recovery_grant_can_subscribe() {
    let (tx, rx) = broadcast::channel(4);
    let (issuer, access) = bind_reader(ResourceOwner::Filament);
    let topics = Topics::new(rx, access);
    let (other, _) = bind_reader(ResourceOwner::Filament);
    for denied in [
        issuer.issue(scope(), ReadPurpose::History).unwrap(),
        other.issue(scope(), ReadPurpose::Recovery).unwrap(),
    ] {
        assert!(matches!(
            topics.measurements(&denied),
            Err(ReadError::Forbidden)
        ));
    }
    let grant = issuer.issue(scope(), ReadPurpose::Recovery).unwrap();
    let mut sub = topics.measurements(&grant).unwrap();
    assert_eq!(sub.wake().await, Wake::Startup);
    tx.send(Series {
        generation: id(8),
        ..scope().series
    })
    .unwrap();
    assert_eq!(sub.wake().now_or_never(), None);
    tx.send(scope().series).unwrap();
    assert_eq!(sub.wake().await, Wake::Changed);
    drop(tx);
    assert_eq!(sub.wake().await, Wake::Disconnected);
}

fn dryer(revision: u128) -> DryerInputBinding {
    let power = MeterBinding {
        revision: id(revision),
        series: scope().series,
    };
    DryerInputBinding::try_new(id(1), power, None).unwrap()
}

#[tokio::test(start_paused = true)]
async fn a_dryer_rebind_does_not_wake_the_previous_assignment() {
    let (tx, rx) = broadcast::channel(4);
    let (issuer, access) = bind_dryer_reader(id(10));
    let topics = Topics::new(rx, access);
    let assignment = DryerInputScope::try_new(dryer(2), DateTime::UNIX_EPOCH, None).unwrap();
    let (other, _) = bind_dryer_reader(id(10));
    assert!(matches!(
        topics.dryer(&other.issue(assignment)),
        Err(DryerReplayError::Forbidden)
    ));
    let mut sub = topics.dryer(&issuer.issue(assignment)).unwrap();
    assert_eq!(sub.wake().await, Wake::Startup);
    tx.send(dryer(3)).unwrap();
    assert_eq!(sub.wake().now_or_never(), None);
    tx.send(dryer(2)).unwrap();
    assert_eq!(sub.wake().await, Wake::Changed);
}

#[tokio::test(start_paused = true)]
async fn a_slow_reader_catches_up_once_without_blocking_a_peer() {
    let (tx, rx) = broadcast::channel(2);
    let mut slow = subscription(rx);
    let mut fast = subscription(tx.subscribe());
    assert_eq!(slow.wake().await, Wake::Startup);
    assert_eq!(fast.wake().await, Wake::Startup);
    for _ in 0..8 {
        tx.send(scope().series).unwrap();
        assert_eq!(fast.wake().await, Wake::Changed);
    }
    assert_eq!(slow.wake().await, Wake::Lagged);
    assert_eq!(slow.wake().now_or_never(), None);
    tx.send(scope().series).unwrap();
    assert_eq!(slow.wake().await, Wake::Changed);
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
    let mut sub = subscription(owner.subscribe());
    let (permit, access) = bind_producer(scope().series);
    let writer = owner.writer(access);
    assert_eq!(sub.wake().await, Wake::Startup);
    let input = reading(30, 12, watts(70.0));
    assert_eq!(
        writer.submit(&permit, input).await,
        Ok(WriteOutcome::Committed)
    );
    assert_eq!(sub.wake().await, Wake::Changed);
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
    tx.send(hints.recv().await.unwrap()).unwrap();
    assert_eq!(sub.wake().await, Wake::Changed);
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
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(2)).await;
    assert_eq!(sub.wake().await, Wake::Periodic);
    tokio::time::resume();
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
