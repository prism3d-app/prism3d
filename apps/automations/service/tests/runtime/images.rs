use super::*;
use prism3d_contracts::{
    snapshot_owner_v2::{Action, Module},
    snapshots_v1::{DatabaseFormat, OwnerVersion, SchemaVersion, SnapshotError, SnapshotKey},
};
use prism3d_snapshots::Config;

#[tokio::test]
async fn refuses_divergent_restart() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        assert_eq!(owner.list(&site.admin).await, Ok(vec![]));
        let rotated = History {
            timeline: id(29).into(),
            ..history()
        };
        site.data().deployment.write().await.0.history = rotated;
        assert!(matches!(
            site.db
                .open(
                    &site.host,
                    Mount {
                        history: rotated,
                        ..original()
                    }
                )
                .await,
            Err(StartError::Diverged)
        ));
    }
}

#[tokio::test]
async fn never_migrates_a_peer_store_or_implicitly_selected_database() {
    let site = Workshop::new(false).await;
    let peer = Db::Sqlite(site.root.path().join("observations.db"));
    assert!(matches!(
        peer.open(&site.host, original()).await,
        Err(StartError::NotDedicated)
    ));
    for url in [
        "postgres://localhost",
        "postgres://localhost/db?dbname=other",
    ] {
        assert!(matches!(
            Automations::postgres(url, original(), Arc::new(site.host.clone())).await,
            Err(StartError::PostgresUrl)
        ));
    }
}

#[tokio::test]
async fn timeline_change_fences_the_running_owner_and_invalidates_capture() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    let Db::Sqlite(path) = &site.db else {
        unreachable!()
    };
    use sqlx::ConnectOptions;
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .connect()
        .await
        .unwrap();
    sqlx::query("UPDATE automation_owner SET timeline = ?")
        .bind(id(100))
        .execute(&mut conn)
        .await
        .unwrap();
    assert_eq!(owner.list(&site.admin).await, Err(Error::Store));
    let directory = private_directory();
    let participant = owner.snapshot(Config {
        namespace: id(30).into(),
        directory: directory.path().canonicalize().unwrap(),
        requirements: vec![],
    });
    let key = SnapshotKey {
        id: id(101).into(),
        history: history(),
    };
    let grant = |action| {
        participant
            .issuer
            .issue(participant.owner.scope(key, action))
    };
    assert_eq!(
        participant.port.capture(&grant(Action::Capture), key).await,
        Err(SnapshotError::Diverged)
    );
    participant
        .port
        .release(&grant(Action::Release), key)
        .await
        .unwrap();
    assert_eq!(directory.path().read_dir().unwrap().count(), 0);
}

fn private_directory() -> tempfile::TempDir {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir().unwrap()
}

pub(super) async fn image(site: &Workshop, owner: &Automations, n: u128) -> Vec<u8> {
    let key = SnapshotKey {
        id: id(n).into(),
        history: history(),
    };
    let directory = private_directory();
    let participant = owner.snapshot(Config {
        namespace: id(30).into(),
        directory: directory.path().canonicalize().unwrap(),
        requirements: vec![],
    });
    let registered = participant.owner;
    let port = participant.port;
    let grant = |action| participant.issuer.issue(registered.scope(key, action));
    let wrong = SnapshotKey {
        id: id(31).into(),
        ..key
    };
    assert_eq!(
        port.capture(&grant(Action::Capture), wrong).await,
        Err(SnapshotError::Forbidden)
    );
    let report = port.capture(&grant(Action::Capture), key).await.unwrap();
    assert_eq!(report.key, key);
    assert_eq!(report.owner.module, Module::Automations);
    assert_eq!(report.owner.namespace, id(30).into());
    assert_eq!(report.image.owner_version, OwnerVersion(1));
    assert_eq!(report.image.schema_version, SchemaVersion(4));
    assert_eq!(
        report.image.format,
        match site.db {
            Db::Sqlite(_) => DatabaseFormat::SqliteOnlineBackup,
            Db::Postgres(_) => DatabaseFormat::PostgresExport,
        }
    );
    assert_eq!(report.objects, []);
    let open = grant(Action::Open(report.image));
    let bytes = port.open(&open, key, report.image).await.unwrap();
    assert_eq!(
        port.release(&open, key).await,
        Err(SnapshotError::Forbidden)
    );
    port.release(&grant(Action::Release), key).await.unwrap();
    assert_eq!(
        port.open(&open, key, report.image).await.err(),
        Some(SnapshotError::Unverified)
    );
    read_verified(bytes, report.image.content.bytes).await
}

async fn read_verified(
    mut bytes: Box<dyn prism3d_contracts::snapshots_v1::SnapshotBytes>,
    expected: u64,
) -> Vec<u8> {
    let mut result = Vec::new();
    let mut buf = [0; 4096];
    loop {
        let read = bytes.read(&mut buf).await.unwrap();
        if read == 0 {
            break;
        }
        result.extend_from_slice(&buf[..read]);
    }
    assert_eq!(u64::try_from(result.len()).unwrap(), expected);
    result
}

pub(super) async fn copy(site: &Workshop, bytes: Vec<u8>) -> Db {
    if matches!(site.db, Db::Sqlite(_)) {
        let path = site.root.path().join("restored.db");
        tokio::fs::write(&path, bytes).await.unwrap();
        return Db::Sqlite(path);
    }
    let db = test_support::postgres().await;
    sqlx::migrate!("./migrations/postgres")
        .run(&db.pool)
        .await
        .unwrap();
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::query("delete from _sqlx_migrations")
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut tables = std::collections::HashMap::<String, Vec<serde_json::Value>>::new();
    for line in std::str::from_utf8(&bytes).unwrap().lines() {
        let (name, row) = serde_json::from_str(line).unwrap();
        tables.entry(name).or_default().push(row);
    }
    // These are known fixture relations, never identifiers from the export.
    macro_rules! load {
        ($table:literal) => {
            sqlx::query(concat!(
                "insert into ",
                $table,
                " select * from json_populate_recordset(null::",
                $table,
                ", $1::json)"
            ))
            // Empty tables contribute no rows to the export (for example,
            // receipts after disabling the only active revision).
            .bind(serde_json::to_string(&tables.remove($table).unwrap_or_default()).unwrap())
            .execute(&mut *tx)
            .await
            .unwrap();
        };
    }
    load!("_sqlx_migrations");
    load!("automation_owner");
    load!("automation_rules");
    load!("automation_revisions");
    load!("automation_receipts");
    load!("automation_actions");
    load!("automation_retired");
    assert!(tables.is_empty());
    tx.commit().await.unwrap();
    Db::Postgres(db)
}

#[tokio::test]
async fn missing_deployment_evidence_cannot_create_an_empty_owner() {
    let site = Workshop::new(false).await;
    let Db::Sqlite(path) = &site.db else {
        unreachable!()
    };
    let mut writer = site.data().deployment.write().await;
    assert!(matches!(
        site.db.open(&site.host, original()).await,
        Err(StartError::Custody(Error::Dependency(Problem::Unavailable)))
    ));
    let missing = Mount {
        generation: MountGeneration(Uuid::nil()),
        ..original()
    };
    writer.0 = missing;
    drop(writer);
    assert!(matches!(
        site.db.open(&site.host, missing).await,
        Err(StartError::Diverged)
    ));
    assert!(!path.try_exists().unwrap());
}

#[tokio::test]
async fn restored_or_rotated_deployment_cannot_reuse_an_old_handle() {
    for site in Workshop::both().await {
        let mut owner = site.open().await;
        let saved = owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        let finished = event(46, Evidence::Job(Outcome::Finished));
        site.job(finished);
        let fence = &site.data().deployment;
        let mut writer = fence.write().await;
        assert_eq!(owner.reconcile().await, Err(Problem::Unavailable.into()));
        assert_eq!(site.mails(), []);
        writer.1 = Admission::Recovery;
        drop(writer);
        assert_eq!(
            owner.save(&site.admin, SECOND, None, rule(DRYING)).await,
            Err(Problem::Gap.into())
        );
        assert_eq!(
            owner
                .save(&site.admin, FIRST, Some(saved.revision), rule(DRYING))
                .await,
            Err(Problem::Gap.into())
        );
        assert_eq!(owner.list(&site.admin).await.unwrap(), [saved]);
        assert_eq!(
            owner.preview(&site.admin, FIRST).await.unwrap()[0].fact,
            finished
        );
        assert_eq!(owner.history(&site.admin, FIRST).await.unwrap(), []);
        fence.write().await.1 = Admission::Live;
        owner.reconcile().await.unwrap();
        let delivered = site.mails();
        assert_eq!(delivered.len(), 1);

        // Another mount can be approved for the very same timeline. The
        // old handle can no longer read, edit, settle or run against it.
        fence.write().await.0 = recovered();
        site.job(event(47, Evidence::Job(Outcome::Finished)));
        assert_eq!(owner.list(&site.admin).await, Err(Problem::Gap.into()));
        assert_eq!(
            owner.preview(&site.admin, FIRST).await,
            Err(Problem::Gap.into())
        );
        assert_eq!(
            owner.history(&site.admin, FIRST).await,
            Err(Problem::Gap.into())
        );
        assert_eq!(
            owner.reconcile_receipts(&NoReceipts, None).await,
            Err(Problem::Gap.into())
        );
        let (_wake, hints) = tokio::sync::watch::channel(());
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), owner.run(hints)).await,
            Ok(Err(Problem::Gap.into()))
        );
        assert_eq!(site.mails(), delivered);
    }
}

#[tokio::test]
async fn restoring_a_pre_send_image_cannot_repeat_a_completed_notification() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let saved = owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        let before = image(&site, &owner, 42).await;
        let finished = event(43, Evidence::Job(Outcome::Finished));
        site.job(finished);
        owner.reconcile().await.unwrap();
        let delivered = site.mails();
        assert_eq!(delivered.len(), 1);
        drop(owner);

        // The original authority, feed and timeline still match. The restored
        // journal predates the action, so no receipt lookup can find it.
        let copy = copy(&site, before).await;
        assert!(matches!(
            copy.open(&site.host, recovered()).await,
            Err(StartError::Diverged)
        ));
        // Even after the deployment permits inspection of this specific
        // restore, a successful empty scan is not permission to resume.
        *site.data().deployment.write().await = (recovered(), Admission::Recovery);
        let mut restored = copy.open(&site.host, recovered()).await.unwrap();
        let scan = restored
            .reconcile_receipts(&NoReceipts, None)
            .await
            .unwrap();
        assert_eq!((scan.settled, scan.unresolved, scan.next), (0, 0, None));
        assert_eq!(restored.list(&site.admin).await.unwrap(), [saved]);
        assert_eq!(restored.history(&site.admin, FIRST).await.unwrap(), []);
        let result = restored.reconcile().await;
        assert_eq!(site.mails(), delivered);
        assert_eq!(result, Err(Problem::Gap.into()));
        assert_eq!(restored.history(&site.admin, FIRST).await.unwrap(), []);
    }
}

struct NoReceipts;

impl automations_service::ports::Receipts for NoReceipts {
    fn receipt(&self, _: ActionId, _: Destination) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async { Ok(None) })
    }
}

#[tokio::test]
async fn empty_owner_participates_and_restored_timer_cannot_use_a_revoked_grant() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        assert!(!image(&site, &owner, 32).await.is_empty());
        owner
            .save(&site.admin, FIRST, None, rule(readings::watts(60)))
            .await
            .unwrap();
        owner
            .save(&site.admin, SECOND, None, rule(JOB))
            .await
            .unwrap();
        site.sample(1, Some(60.0)).await;
        site.job(event(33, Evidence::Job(Outcome::Finished)));
        assert_eq!(owner.reconcile().await, Ok(Some(at(61))));
        let captured = image(&site, &owner, 34).await;
        let delivered = owner.history(&site.admin, SECOND).await.unwrap();
        site.sample(61, Some(70.0)).await;
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 2);
        drop(owner);
        *site.data().version.write().await = GrantRevision(id(35));
        let restored = copy(&site, captured).await;
        // Deployment approves this mount. Only the restored database can
        // tell us that its own timeline does not match the proposed one.
        let diverged = Mount {
            history: History {
                timeline: id(36).into(),
                ..history()
            },
            ..recovered()
        };
        *site.data().deployment.write().await = (diverged, Admission::Recovery);
        assert!(matches!(
            restored.open(&site.host, diverged).await,
            Err(StartError::Diverged)
        ));
        // Inspect only under the fixture's original history, with the current
        // Host grant. The image is not an installation recovery decision.
        *site.data().deployment.write().await = (recovered(), Admission::Recovery);
        let reader = restored.open(&site.host, recovered()).await.unwrap();
        assert_eq!(
            reader.list(&site.admin).await.unwrap()[0].deadline,
            Some(at(61))
        );
        assert_eq!(
            reader.history(&site.admin, SECOND).await.unwrap(),
            delivered
        );
        assert_eq!(reader.reconcile().await, Err(Problem::Gap.into()));
        // Even an independent deployment approval cannot revive a revoked grant.
        site.data().deployment.write().await.1 = Admission::Live;
        assert_eq!(reader.reconcile().await, Ok(None));
        let stopped = reader.list(&site.admin).await.unwrap();
        assert_eq!(stopped[0].problem, Some(Problem::Revoked));
        assert_eq!(stopped[0].deadline, None);
        assert_eq!(site.mails().len(), 2);
    }
}
