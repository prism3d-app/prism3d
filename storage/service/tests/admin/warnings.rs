use std::sync::{Arc, Mutex};
use std::time::Duration;

use prism3d_contracts::host::notifications_v1::{
    self as delivery, ActionId, Destination, Grant, Notifications, Operation, Receipt,
};
use prism3d_contracts::storage::warnings_v1::Threshold;
use prism3d_storage::registry::{CapacityEdit, LocalRegistry, WarningWorker};
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use tokio::sync::Notify;

use super::{capacity::empty, *};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Message {
    Low,
    Offline,
}

#[derive(Clone, Copy)]
struct Attempt {
    action: ActionId,
    target: Destination,
    message: Message,
    result: Receipt,
}

#[derive(Default)]
struct Sender {
    enabled: Mutex<Vec<Destination>>,
    attempts: Mutex<Vec<Attempt>>,
    failed: Mutex<Option<Destination>>,
    stalled: Mutex<Option<Destination>>,
    started: Notify,
    pause_lookup: AtomicBool,
    resume: Notify,
    offline: AtomicBool,
    list_failed: AtomicBool,
    pause_list: AtomicBool,
}

impl Sender {
    fn worker(self: &Arc<Self>, registry: &Arc<LocalRegistry>) -> WarningWorker {
        let (grant, _) = delivery::bind(delivery::Caller::Storage);
        WarningWorker::new(registry.clone(), self.clone(), grant)
    }

    fn enable(&self) -> Destination {
        let destination = Destination {
            id: Uuid::new_v4().into(),
            revision: Uuid::new_v4().into(),
        };
        self.enabled.lock().unwrap().push(destination);
        destination
    }

    fn messages(&self) -> Vec<Message> {
        self.attempts
            .lock()
            .unwrap()
            .iter()
            .map(|a| a.message)
            .collect()
    }
}

impl Notifications for Sender {
    fn destinations<'a>(&'a self, _: &'a Grant) -> Operation<'a, Vec<Destination>> {
        if self.list_failed.load(Ordering::SeqCst) {
            return Box::pin(ready(Err(delivery::Error::Unavailable)));
        }
        Box::pin(async {
            if self.pause_list.swap(false, Ordering::SeqCst) {
                self.started.notify_one();
                self.resume.notified().await;
            }
            Ok(self.enabled.lock().unwrap().clone())
        })
    }

    fn receipt<'a>(
        &'a self,
        _: &'a Grant,
        action: ActionId,
        target: Destination,
    ) -> Operation<'a, Option<Receipt>> {
        if self.offline.load(Ordering::SeqCst) {
            return Box::pin(ready(Err(delivery::Error::Unavailable)));
        }
        Box::pin(async move {
            if self.pause_lookup.swap(false, Ordering::SeqCst) {
                self.started.notify_one();
                self.resume.notified().await;
            }
            let attempts = self.attempts.lock().unwrap();
            let previous = attempts
                .iter()
                .find(|a| a.action == action && a.target.id == target.id);
            match previous {
                Some(a) if a.target != target => Err(delivery::Error::Changed),
                receipt => Ok(receipt.map(|a| a.result)),
            }
        })
    }

    fn deliver<'a>(
        &'a self,
        _: &'a Grant,
        action: ActionId,
        target: Destination,
        content: delivery::Content<'a>,
    ) -> Operation<'a, Receipt> {
        let message = match content {
            delivery::Content::LowSpace => Message::Low,
            delivery::Content::StorageUnavailable => Message::Offline,
            delivery::Content::Printer(_) => panic!("Storage cannot render private content"),
        };
        let result = if *self.failed.lock().unwrap() == Some(target) {
            Receipt::Failed
        } else if *self.stalled.lock().unwrap() == Some(target) {
            Receipt::Uncertain
        } else {
            Receipt::Delivered
        };
        self.attempts.lock().unwrap().push(Attempt {
            action,
            target,
            message,
            result,
        });
        if result == Receipt::Uncertain {
            self.started.notify_one();
            return Box::pin(std::future::pending());
        }
        Box::pin(ready(Ok(result)))
    }
}

#[tokio::test]
async fn low_space_and_outages_have_independent_lifetimes_across_restarts() {
    on_both_engines(async |fixture| {
        let (issuer, host) = bind_host();
        let caller = host.sign_in(&issuer);
        let registry = Arc::new(fixture.connect().await);
        let location = registry.register(ROOT, "Private").await.unwrap();
        let id = location.id;
        let admin = registry.admin(&host);
        let revision = admin
            .edit_capacity(
                &caller,
                id,
                location.revision,
                CapacityEdit::QuotaBytes(Some(8192)),
            )
            .await
            .unwrap();
        let revision = admin
            .edit_capacity(
                &caller,
                id,
                revision,
                CapacityEdit::Warning(Threshold::RemainingPercent(50)),
            )
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        sender.enable();
        let worker = sender.worker(&registry);
        worker.sweep().await;
        assert!(sender.messages().is_empty());

        let (grant, access) = bind_owner(Uuid::new_v4().into());
        registry
            .objects(access)
            .reserve(&grant, empty(id))
            .await
            .unwrap();
        worker.sweep().await;
        worker.sweep().await;
        assert_eq!(sender.messages(), [Message::Low]);
        let mount = fixture.path(ROOT);
        let offline = mount.with_extension("unmounted");
        fs::rename(mount, &offline).await.unwrap();
        worker.sweep().await;
        let restarted = sender.worker(&Arc::new(fixture.connect().await));
        restarted.sweep().await;
        assert_eq!(sender.messages(), [Message::Low, Message::Offline]);
        fs::rename(&offline, mount).await.unwrap();
        restarted.sweep().await;
        assert_eq!(sender.messages(), [Message::Low, Message::Offline]);

        // Sampling never changes the administrator's edit revision.
        let revision = admin
            .edit_capacity(&caller, id, revision, CapacityEdit::QuotaBytes(Some(16384)))
            .await
            .unwrap();
        restarted.sweep().await;
        admin
            .edit_capacity(&caller, id, revision, CapacityEdit::QuotaBytes(Some(8192)))
            .await
            .unwrap();
        restarted.sweep().await;
        fs::rename(mount, &offline).await.unwrap();
        restarted.sweep().await;
        assert_eq!(
            sender.messages(),
            [
                Message::Low,
                Message::Offline,
                Message::Low,
                Message::Offline
            ]
        );
    })
    .await;
}

#[tokio::test]
async fn a_missing_limit_is_not_recovery_and_disabling_ends_the_low_episode() {
    on_both_engines(async |fixture| {
        let (issuer, host) = bind_host();
        let caller = host.sign_in(&issuer);
        let registry = Arc::new(
            fixture
                .connect()
                .await
                .with_local_quota(ROOT, 4096)
                .unwrap(),
        );
        let location = registry.register(ROOT, "Private").await.unwrap();
        let admin = registry.admin(&host);
        let warning = CapacityEdit::Warning(Threshold::RemainingPercent(100));
        let revision = admin
            .edit_capacity(&caller, location.id, location.revision, warning)
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        let worker = sender.worker(&registry);
        worker.sweep().await;
        assert!(sender.messages().is_empty());
        sender.enable();
        sender.list_failed.store(true, Ordering::SeqCst);
        worker.sweep().await;
        assert!(sender.messages().is_empty());
        sender.list_failed.store(false, Ordering::SeqCst);
        sender.offline.store(true, Ordering::SeqCst);
        worker.sweep().await;
        assert!(sender.messages().is_empty());
        sender.offline.store(false, Ordering::SeqCst);
        worker.sweep().await;
        sender
            .worker(&Arc::new(fixture.connect().await))
            .sweep()
            .await;
        worker.sweep().await;
        assert_eq!(sender.messages(), [Message::Low]);
        let off = CapacityEdit::Warning(Threshold::Off);
        let revision = admin
            .edit_capacity(&caller, location.id, revision, off)
            .await
            .unwrap();
        admin
            .edit_capacity(&caller, location.id, revision, warning)
            .await
            .unwrap();
        worker.sweep().await;
        assert_eq!(sender.messages(), [Message::Low, Message::Low]);
    })
    .await;
}

#[tokio::test]
async fn a_removed_location_does_not_stop_checks_for_other_destinations() {
    on_both_engines(async |fixture| {
        let (issuer, host) = bind_host();
        let caller = host.sign_in(&issuer);
        let registry = Arc::new(fixture.connect().await);
        let first = registry.register(ROOT, "First").await.unwrap();
        registry.register(OTHER, "Second").await.unwrap();
        let mount = fixture.path(OTHER);
        fs::rename(mount, mount.with_extension("offline"))
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        sender.enable();
        sender.pause_list.store(true, Ordering::SeqCst);
        let worker = sender.worker(&registry);
        let mut sweep = Box::pin(worker.sweep());
        tokio::select! {
            () = &mut sweep => panic!("expected a destination lookup"),
            () = sender.started.notified() => (),
        }
        registry
            .admin(&host)
            .remove_empty(&caller, first)
            .await
            .unwrap();
        sender.resume.notify_one();
        sweep.await;
        assert_eq!(sender.messages(), [Message::Offline]);
    })
    .await;
}

#[tokio::test]
async fn a_stuck_recipient_list_cannot_hide_recovery_or_replay_a_warning() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap().join("private");
    fs::create_dir(&root).await.unwrap();
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    let registry = Arc::new(
        LocalRegistry::sqlite(pool.clone(), [(ROOT.into(), root.clone())].into())
            .await
            .unwrap(),
    );
    registry.register(ROOT, "Local").await.unwrap();
    let sender = Arc::new(Sender::default());
    sender.enable();
    let worker = sender.worker(&registry);
    let offline = root.with_extension("offline");
    fs::rename(&root, &offline).await.unwrap();
    worker.sweep().await;
    fs::rename(&offline, &root).await.unwrap();
    sender.pause_list.store(true, Ordering::SeqCst);
    let mut sweep = Box::pin(worker.sweep());
    tokio::select! {
        () = &mut sweep => panic!("expected a destination lookup"),
        () = sender.started.notified() => (),
    }
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(21)).await;
    tokio::time::resume();
    sweep.await;
    fs::rename(&root, &offline).await.unwrap();
    worker.sweep().await;
    assert_eq!(sender.messages(), [Message::Offline, Message::Offline]);
    pool.close().await;
    worker.sweep().await;
    assert_eq!(sender.messages(), [Message::Offline, Message::Offline]);
}

#[tokio::test]
async fn a_new_claim_must_precede_off_or_be_refused_after_it() {
    on_both_engines(async |fixture| {
        let (issuer, host) = bind_host();
        let caller = host.sign_in(&issuer);
        let registry = Arc::new(
            fixture
                .connect()
                .await
                .with_local_quota(ROOT, 4096)
                .unwrap(),
        );
        let location = registry.register(ROOT, "Local").await.unwrap();
        let admin = registry.admin(&host);
        let low = CapacityEdit::Warning(Threshold::RemainingBytes(4096));
        let revision = admin
            .edit_capacity(&caller, location.id, location.revision, low)
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        sender.enable();
        sender.worker(&registry).sweep().await;
        let action = sender.attempts.lock().unwrap()[0].action;
        let claims = registry.warning_claims();
        let claim = claims.hold(action).await.unwrap();
        // Probe the exact conflict without relying on scheduler speed.
        match &fixture.database {
            common::Database::Sqlite(path) => {
                let options = SqliteConnectOptions::new()
                    .filename(path)
                    .busy_timeout(Duration::ZERO);
                let mut writer = SqliteConnection::connect_with(&options).await.unwrap();
                let error = writer.begin_with("BEGIN IMMEDIATE").await.unwrap_err();
                assert_eq!(
                    error.as_database_error().unwrap().code().as_deref(),
                    Some("5")
                );
            }
            common::Database::Postgres(pg) => {
                let error = sqlx::query(
                    "select 1 from storage_locations where id = $1 for no key update nowait",
                )
                .bind(Uuid::from(location.id))
                .execute(&pg.pool)
                .await
                .unwrap_err();
                assert_eq!(
                    error.as_database_error().unwrap().code().as_deref(),
                    Some("55P03")
                );
            }
        }
        drop(claim);
        let off = CapacityEdit::Warning(Threshold::Off);
        admin
            .edit_capacity(&caller, location.id, revision, off)
            .await
            .unwrap();
        assert!(matches!(
            claims.hold(action).await,
            Err(RegistryError::Conflict)
        ));
    })
    .await;
}

#[tokio::test]
async fn an_enabled_threshold_edit_requires_new_evidence_but_not_a_duplicate_alert() {
    on_both_engines(async |fixture| {
        let (issuer, host) = bind_host();
        let caller = host.sign_in(&issuer);
        let registry = Arc::new(
            fixture
                .connect()
                .await
                .with_local_quota(ROOT, 4096)
                .unwrap(),
        );
        let location = registry.register(ROOT, "Local").await.unwrap();
        let admin = registry.admin(&host);
        let rule = |bytes| CapacityEdit::Warning(Threshold::RemainingBytes(bytes));
        let revision = admin
            .edit_capacity(&caller, location.id, location.revision, rule(8192))
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        sender.enable();
        let worker = sender.worker(&registry);
        worker.sweep().await;
        let action = sender.attempts.lock().unwrap()[0].action;
        let claims = registry.warning_claims();
        let revision = admin
            .edit_capacity(&caller, location.id, revision, rule(4096))
            .await
            .unwrap();
        assert!(matches!(
            claims.hold(action).await,
            Err(RegistryError::Conflict)
        ));
        worker.sweep().await;
        drop(claims.hold(action).await.unwrap());
        admin
            .edit_capacity(&caller, location.id, revision, rule(1))
            .await
            .unwrap();
        assert!(matches!(
            claims.hold(action).await,
            Err(RegistryError::Conflict)
        ));
        worker.sweep().await;
        assert!(matches!(
            claims.hold(action).await,
            Err(RegistryError::Conflict)
        ));
        assert_eq!(sender.messages(), [Message::Low]);
    })
    .await;
}

#[tokio::test]
async fn a_stalled_first_location_cannot_postpone_recovery_for_the_second() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        registry.register(ROOT, "A").await.unwrap();
        registry.register(OTHER, "B").await.unwrap();
        let a = fixture.path(ROOT);
        let b = fixture.path(OTHER);
        let sender = Arc::new(Sender::default());
        let recipient = sender.enable();
        let worker = sender.worker(&registry);
        fs::rename(b, b.with_extension("offline")).await.unwrap();
        worker.sweep().await;
        let action = sender.attempts.lock().unwrap()[0].action;
        fs::rename(b.with_extension("offline"), b).await.unwrap();
        fs::rename(a, a.with_extension("offline")).await.unwrap();
        *sender.stalled.lock().unwrap() = Some(recipient);
        let mut sweep = Box::pin(worker.sweep());
        tokio::select! {
            () = &mut sweep => panic!("expected a pending provider"),
            () = sender.started.notified() => (),
        }
        assert!(matches!(
            registry.warning_claims().hold(action).await,
            Err(RegistryError::Conflict)
        ));
        assert_eq!(sender.messages(), [Message::Offline, Message::Offline]);
    })
    .await;
}

#[tokio::test]
async fn disabling_a_warning_while_looking_up_a_receipt_cancels_the_send() {
    on_both_engines(async |fixture| {
        let (issuer, host) = bind_host();
        let caller = host.sign_in(&issuer);
        let registry = Arc::new(
            fixture
                .connect()
                .await
                .with_local_quota(ROOT, 4096)
                .unwrap(),
        );
        let location = registry.register(ROOT, "Local").await.unwrap();
        let admin = registry.admin(&host);
        let low = CapacityEdit::Warning(Threshold::RemainingBytes(4096));
        let revision = admin
            .edit_capacity(&caller, location.id, location.revision, low)
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        sender.enable();
        sender.pause_lookup.store(true, Ordering::SeqCst);
        let worker = sender.worker(&registry);
        let mut sweep = Box::pin(worker.sweep());
        tokio::select! {
            () = &mut sweep => panic!("expected a receipt lookup"),
            () = sender.started.notified() => (),
        }
        let off = CapacityEdit::Warning(Threshold::Off);
        admin
            .edit_capacity(&caller, location.id, revision, off)
            .await
            .unwrap();
        sender.resume.notify_one();
        sweep.await;
        worker.sweep().await;
        assert!(sender.messages().is_empty());
    })
    .await;
}

#[tokio::test]
async fn interrupted_fanout_never_retries_a_failure_or_holds_admission() {
    on_both_engines(async |fixture| {
        let registry = Arc::new(fixture.connect().await);
        let healthy = registry.register(ROOT, "Ready").await.unwrap();
        registry.register(OTHER, "Missing").await.unwrap();
        let mount = fixture.path(OTHER);
        fs::rename(mount, mount.with_extension("offline"))
            .await
            .unwrap();
        let sender = Arc::new(Sender::default());
        let stalled = sender.enable();
        let failed = sender.enable();
        let delivered = sender.enable();
        *sender.stalled.lock().unwrap() = Some(stalled);
        *sender.failed.lock().unwrap() = Some(failed);
        let worker = sender.worker(&registry);
        let mut sweep = Box::pin(worker.sweep());
        tokio::select! {
            () = &mut sweep => panic!("expected a pending provider"),
            () = sender.started.notified() => (),
        }
        let (grant, access) = bind_owner(Uuid::new_v4().into());
        let objects = registry.objects(access);
        tokio::time::timeout(
            Duration::from_secs(5),
            objects.reserve(&grant, empty(healthy.id)),
        )
        .await
        .unwrap()
        .unwrap();
        tokio::time::timeout(Duration::from_secs(5), snapshot(&registry))
            .await
            .unwrap();
        drop(sweep);
        sender.enabled.lock().unwrap()[0].revision = Uuid::new_v4().into();
        sender
            .worker(&Arc::new(fixture.connect().await))
            .sweep()
            .await;
        let attempts = sender.attempts.lock().unwrap();
        assert_eq!(attempts.len(), 3);
        assert!(
            attempts
                .iter()
                .all(|a| a.action == attempts[0].action && a.message == Message::Offline)
        );
        for (target, result) in [
            (stalled, Receipt::Uncertain),
            (failed, Receipt::Failed),
            (delivered, Receipt::Delivered),
        ] {
            assert!(
                attempts
                    .iter()
                    .any(|a| a.target == target && a.result == result)
            );
        }
    })
    .await;
}

async fn snapshot(registry: &LocalRegistry) {
    use prism3d_contracts::snapshots_v1::{History, OwnerAction, SnapshotKey};
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let key = SnapshotKey {
        history: History {
            installation: Uuid::new_v4().into(),
            timeline: Uuid::new_v4().into(),
        },
        id: Uuid::new_v4().into(),
    };
    let owner = registry.snapshot(
        prism3d_snapshots::Config {
            namespace: Uuid::new_v4().into(),
            directory: directory.path().canonicalize().unwrap(),
            requirements: vec![],
        },
        registry.installation().await.unwrap().lineage,
    );
    owner
        .port
        .capture(&owner.grant(key, OwnerAction::Capture), key)
        .await
        .unwrap();
    owner
        .port
        .release(&owner.grant(key, OwnerAction::Release), key)
        .await
        .unwrap();
}
