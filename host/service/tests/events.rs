//! Release wiring with bounded owner contract fixtures.

use std::time::Duration;

use chrono::DateTime;
use futures_util::FutureExt;
use prism3d_contracts::observations::{
    dryer_inputs_v1::{
        DryerInputBinding, DryerInputScope, DryerReplayError, MeterBinding, bind_dryer_reader,
    },
    measurements_v1::{
        BindingScope, Capability, ReadError, ReadPurpose, Resource, ResourceOwner, Series,
        bind_reader,
    },
};
use prism3d_host::events::{Subscription, Topics, Wake};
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
