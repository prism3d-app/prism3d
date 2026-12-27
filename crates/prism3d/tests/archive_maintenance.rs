//! Real logical release, recovery, and cut exclusion, without a deployment.
#![cfg(any(target_os = "linux", target_os = "macos"))]

mod common;
#[path = "archive_maintenance/fixture.rs"]
mod fixture;

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use prism3d::custody::archives::{ArchiveOwner, Maintenance, Step, Stopped, Turn, Worker};
use prism3d_contracts::snapshots_v1::{
    Artifact, CaptureFailure, HandoffAction, HandoffScope, InstallationSnapshots, SnapshotError,
    Status,
};
use prism3d_contracts::storage::objects_v1::StorageError;
use prism3d_observations::archive::ArchiveError;
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, watch};
use tokio::time::{advance, pause, resume, timeout};
use uuid::Uuid;

use fixture::{NAMESPACE, Site, Supervisor, history, request};

const FIRST: Uuid = Uuid::from_u128(101);
const SECOND: Uuid = Uuid::from_u128(102);
const THIRD: Uuid = Uuid::from_u128(103);
const FOURTH: Uuid = Uuid::from_u128(104);
const WAIT: Duration = Duration::from_secs(10);

fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(seconds, 123_456_789).unwrap()
}

fn assert_release_refused(step: Step) {
    assert!(
        matches!(
            step,
            Step::Failed(ArchiveError::Storage(StorageError::Conflict))
        ),
        "{step:?}"
    );
}

struct Clock {
    utc: watch::Sender<DateTime<Utc>>,
    turns: mpsc::Receiver<Turn>,
}

fn start(maintenance: Maintenance<Supervisor>, now: DateTime<Utc>) -> (Worker, Clock) {
    let (utc, clock) = watch::channel(now);
    let (send, turns) = mpsc::channel(4);
    let worker = maintenance.start(
        move || *clock.borrow(),
        move |turn| send.try_send(turn).unwrap(),
    );
    (worker, Clock { utc, turns })
}

impl Clock {
    async fn turn(&mut self) -> Turn {
        timeout(WAIT, self.turns.recv()).await.unwrap().unwrap()
    }

    async fn tick(&mut self, now: DateTime<Utc>) -> Turn {
        self.utc.send_replace(now);
        pause();
        advance(Duration::from_secs(60)).await;
        resume();
        self.turn().await
    }
}

#[tokio::test]
async fn startup_and_each_tick_expire_only_one_due_archive_at_trusted_utc() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    let second = site.publish(SECOND, 61).await;
    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(60) - TimeDelta::nanoseconds(1));
    let turn = clock.turn().await;
    assert!(matches!(turn.retry, Step::Idle));
    assert!(matches!(turn.deadline, Step::Idle));
    assert_eq!(site.published(FIRST).await.unwrap(), first);

    let turn = clock.tick(at(61)).await;
    assert!(matches!(turn.deadline, Step::Settled(FIRST)));
    assert_eq!(site.readable(first).await, Err(StorageError::Missing));
    assert_eq!(site.published(SECOND).await.unwrap(), second);
    assert!(matches!(
        clock.tick(at(61)).await.deadline,
        Step::Settled(SECOND)
    ));
    worker.shutdown().await.unwrap();
    assert_eq!(site.readable(second).await, Err(StorageError::Missing));
}

#[tokio::test]
async fn failed_retry_after_restart_cannot_take_the_deadline_slot_or_block_later_recovery() {
    let mut site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    site.catalog.block_publications().await;
    let second = site.publish(SECOND, 61).await;
    let third = site.publish(THIRD, 62).await;
    let fourth = site.publish(FOURTH, 63).await;
    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(60));
    assert_release_refused(clock.turn().await.deadline);
    worker.shutdown().await.unwrap();
    drop(release.snapshots);
    site.reopen().await;
    assert!(matches!(
        site.published(FIRST).await,
        Err(ArchiveError::Expired)
    ));
    assert_eq!(site.readable(first).await, Ok(1));

    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(63));
    let turn = clock.turn().await;
    assert_release_refused(turn.retry);
    assert!(matches!(turn.deadline, Step::Settled(SECOND)));
    assert_eq!(site.readable(second).await, Err(StorageError::Missing));
    assert_eq!(site.published(THIRD).await.unwrap(), third);
    site.catalog.recover().await;
    let turn = clock.tick(at(63)).await;
    assert!(matches!(turn.retry, Step::Backoff));
    assert!(matches!(turn.deadline, Step::Settled(THIRD)));
    assert_eq!(site.readable(first).await, Ok(1));
    assert_eq!(site.published(FOURTH).await.unwrap(), fourth);
    let turn = clock.tick(at(63)).await;
    assert!(matches!(turn.retry, Step::Settled(FIRST)));
    assert!(matches!(turn.deadline, Step::Settled(FOURTH)));
    worker.shutdown().await.unwrap();
    for reference in [first, third, fourth] {
        assert_eq!(site.readable(reference).await, Err(StorageError::Missing));
    }
}

#[tokio::test]
async fn failed_deadline_backs_off_without_stopping_retry_after_a_clock_correction() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    site.catalog.block_publications().await;
    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(60));
    assert_release_refused(clock.turn().await.deadline);
    site.catalog.recover().await;
    let turn = clock.tick(at(1)).await;
    assert!(matches!(turn.deadline, Step::Backoff));
    assert!(matches!(turn.retry, Step::Settled(FIRST)));
    assert_eq!(site.readable(first).await, Err(StorageError::Missing));
    worker.shutdown().await.unwrap();
}

#[tokio::test]
async fn recovery_of_a_backlog_settles_only_one_tombstone_per_turn() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    let second = site.publish(SECOND, 61).await;
    site.catalog.block_publications().await;
    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(61));
    assert_release_refused(clock.turn().await.deadline);
    assert_release_refused(clock.tick(at(61)).await.retry);
    assert_release_refused(clock.tick(at(61)).await.deadline);
    assert!(matches!(
        site.published(SECOND).await,
        Err(ArchiveError::Expired)
    ));

    site.catalog.recover().await;
    assert!(matches!(
        clock.tick(at(61)).await.retry,
        Step::Settled(FIRST)
    ));
    assert_eq!(site.readable(first).await, Err(StorageError::Missing));
    assert_eq!(site.readable(second).await, Ok(1));
    assert!(matches!(
        clock.tick(at(61)).await.retry,
        Step::Settled(SECOND)
    ));
    worker.shutdown().await.unwrap();
    assert_eq!(site.readable(second).await, Err(StorageError::Missing));
}

#[tokio::test]
async fn only_the_registered_namespace_and_owner_history_can_schedule_work() {
    let site = Site::new().await;
    assert_eq!(
        site.bind(site.owner.clone(), Uuid::nil()).err(),
        Some(SnapshotError::Uncertain)
    );
    assert_eq!(
        site.bind(site.owner.clone(), Uuid::from_u128(42)).err(),
        Some(SnapshotError::Uncertain)
    );
    let other = tempfile::tempdir().unwrap();
    let mut stale = history();
    stale.timeline = Uuid::from_u128(999).into();
    let owner = ArchiveOwner::sqlite(&other.path().join("stale.db"), stale)
        .await
        .unwrap();
    assert_eq!(
        site.bind(Arc::new(owner), NAMESPACE).err(),
        Some(SnapshotError::Diverged)
    );
}

async fn refused(worker: Worker, expected: SnapshotError) {
    let stopped = timeout(WAIT, worker.run_until(std::future::pending()))
        .await
        .unwrap()
        .unwrap_err();
    let Stopped::Custody(error) = stopped else {
        panic!("{stopped:?}")
    };
    assert_eq!(error, expected);
}

#[tokio::test]
async fn a_replacement_with_the_same_history_never_authorizes_the_old_runner() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    let stale = site.connect();
    drop(stale.snapshots);
    let _replacement = site.connect();
    let (worker, _clock) = start(stale.maintenance, at(60));
    refused(worker, SnapshotError::Unavailable).await;
    assert_eq!(site.published(FIRST).await.unwrap(), first);
}

#[tokio::test]
async fn a_changed_owner_timeline_quarantines_the_release_even_if_restored_again() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    let release = site.connect();
    site.replace_timeline(Uuid::from_u128(888)).await;
    let (worker, _clock) = start(release.maintenance, at(60));
    refused(worker, SnapshotError::Diverged).await;
    site.replace_timeline(history().timeline.into()).await;
    assert_eq!(site.published(FIRST).await.unwrap(), first);
    assert_eq!(site.readable(first).await, Ok(1));
    drop(release.snapshots);
    assert_eq!(
        site.bind(site.owner.clone(), NAMESPACE).err(),
        Some(SnapshotError::Diverged)
    );
}

#[tokio::test]
async fn a_lost_review_or_rollback_stops_both_queues_before_unlink_or_retry() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    site.catalog.block_publications().await;
    let second = site.publish(SECOND, 61).await;
    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(60));
    assert_release_refused(clock.turn().await.deadline);
    site.catalog.recover().await;
    site.witness.evidence.write().await.reconciled.pins = None;
    clock.utc.send_replace(at(61));
    pause();
    advance(Duration::from_secs(60)).await;
    resume();
    refused(worker, SnapshotError::Uncertain).await;
    assert_eq!(site.readable(first).await, Ok(1));
    drop(release.snapshots);

    site.witness.evidence.write().await.reconciled.pins = Some(history().timeline);
    let release = site.connect();
    let lineage = site.witness.evidence.read().await.lineage;
    site.witness.evidence.write().await.lineage = Uuid::from_u128(90);
    let (worker, _clock) = start(release.maintenance, at(61));
    refused(worker, SnapshotError::Diverged).await;
    site.witness.evidence.write().await.lineage = lineage;
    assert_eq!(
        site.installation.writer(history()).await.err(),
        Some(SnapshotError::Diverged)
    );
    assert_eq!(site.readable(first).await, Ok(1));
    assert_eq!(site.published(SECOND).await.unwrap(), second);
}

#[tokio::test]
async fn shutdown_during_retry_drains_only_that_release_and_never_starts_a_new_unlink() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    site.catalog.block_publications().await;
    let second = site.publish(SECOND, 61).await;
    let release = site.connect();
    let (worker, mut clock) = start(release.maintenance, at(60));
    assert_release_refused(clock.turn().await.deadline);
    worker.shutdown().await.unwrap();
    drop(release.snapshots);
    site.catalog.recover().await;

    let lock = site.catalog.lock_release().await;
    let release = site.connect();
    let (worker, _clock) = start(release.maintenance, at(61));
    timeout(WAIT, async {
        while site.witness.evidence.try_write().is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let shutdown = worker.shutdown();
    tokio::pin!(shutdown);
    assert!(futures::poll!(&mut shutdown).is_pending());
    lock.unlock().await;
    timeout(WAIT, shutdown).await.unwrap().unwrap();
    assert_eq!(site.readable(first).await, Err(StorageError::Missing));
    assert_eq!(site.published(SECOND).await.unwrap(), second);
}

#[tokio::test]
async fn the_idle_runner_allows_a_cut_and_deadline_expiry_preserves_its_exact_pin() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    let (release, issuer) = site.bind(site.owner.clone(), NAMESPACE).unwrap();
    let (worker, mut clock) = start(release.maintenance, at(59));
    assert!(matches!(clock.turn().await.deadline, Step::Idle));
    let key = request().key;
    let grant = |action| issuer.issue(HandoffScope { key, action });
    let host = release.snapshots;
    let status = host
        .request(&grant(HandoffAction::Request), key)
        .await
        .unwrap();
    let Status::Ready(manifest) = status else {
        panic!("{status:?}")
    };
    let [pin] = manifest.objects().collect::<Vec<_>>().try_into().unwrap();
    assert_eq!(pin.version.owner, NAMESPACE.into());
    assert_eq!(pin.version.reference, first);

    assert!(matches!(
        clock.tick(at(60)).await.deadline,
        Step::Settled(FIRST)
    ));
    assert_eq!(site.readable(first).await, Err(StorageError::Missing));
    let artifact = Artifact::Object(pin);
    let mut reader = host
        .open(&grant(HandoffAction::Open(artifact)), key, artifact)
        .await
        .unwrap();
    let mut bytes = Vec::new();
    let mut block = [0; 1024];
    loop {
        let count = reader.read(&mut block).await.unwrap();
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&block[..count]);
    }
    assert_eq!(
        <[u8; 32]>::from(Sha256::digest(bytes)),
        first.content.sha256
    );
    drop(reader);
    host.release(&grant(HandoffAction::Release), key)
        .await
        .unwrap();
    worker.shutdown().await.unwrap();
}

#[tokio::test]
async fn cancelled_shutdown_drains_the_release_before_snapshot_or_rebind() {
    let site = Site::new().await;
    let first = site.publish(FIRST, 60).await;
    let (release, issuer) = site.bind(site.owner.clone(), NAMESPACE).unwrap();
    // Park the Storage mutation after Observations commits the unlink.
    let lock = site.catalog.lock_release().await;
    let (worker, mut clock) = start(release.maintenance, at(60));
    timeout(WAIT, async {
        loop {
            match site.published(FIRST).await {
                Ok(reference) => assert_eq!(reference, first),
                Err(ArchiveError::Expired) => break,
                Err(other) => panic!("{other:?}"),
            }
        }
    })
    .await
    .unwrap();
    {
        let shutdown = worker.shutdown();
        tokio::pin!(shutdown);
        assert!(futures::poll!(shutdown).is_pending());
    }
    assert!(site.witness.evidence.try_write().is_err());
    let grant = issuer.issue(request());
    assert_eq!(
        release.snapshots.request(&grant, request().key).await,
        Ok(Status::Failed(CaptureFailure::Interrupted))
    );
    drop(release.snapshots);
    assert_eq!(
        site.bind(site.owner.clone(), NAMESPACE).err(),
        Some(SnapshotError::Conflict)
    );
    lock.unlock().await;
    assert!(matches!(clock.turn().await.deadline, Step::Settled(FIRST)));
    assert!(timeout(WAIT, clock.turns.recv()).await.unwrap().is_none());
    assert_eq!(site.readable(first).await, Err(StorageError::Missing));
    let _replacement = site.connect();
}
