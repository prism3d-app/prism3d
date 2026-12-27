//! Isolated recovery rehearsal, not a deployment restore or authorization
//! to replace a live installation with an older owner image.

use super::*;
use prism3d_snapshots::{Database, Schema};
use sqlx::migrate::{MigrateError, Migrator};
use std::sync::LazyLock;

fn previous(history: Migrator) -> Migrator {
    Migrator::with_migrations(history.iter().take(5).cloned().collect())
}

static SQLITE: LazyLock<Migrator> =
    LazyLock::new(|| previous(sqlx::migrate!("./migrations/sqlite")));
static POSTGRES: LazyLock<Migrator> =
    LazyLock::new(|| previous(sqlx::migrate!("./migrations/postgres")));

async fn before_upgrade(database: Database) -> Vec<u8> {
    let directory = private_directory();
    let peer = database.participant_in_history(
        Config {
            namespace: Uuid::from_u128(4).into(),
            directory: directory.path().canonicalize().unwrap(),
            requirements: vec![],
        },
        Schema {
            module: Module::Observations,
            tables: &[
                "_sqlx_migrations",
                "observation_owner",
                "observation_sources",
                "observation_series",
                "observations",
                "dryer_streams",
                "dryer_inputs",
                "graph_retention",
                "capture_policy",
                "capture_windows",
            ],
            sequences: &[],
            inventory: None,
        },
        point().history,
    );
    let grant = peer.grant(point(), OwnerAction::Capture);
    let report = peer.port.capture(&grant, point()).await.unwrap();
    assert_eq!(report.image.image.schema_version, SchemaVersion(5));
    assert!(report.objects.is_empty());
    copy_and_release(&peer, report.image).await
}

macro_rules! seed {
    ($pool:expr) => {{
        let history = point().history;
        sqlx::query("insert into observation_owner values (1, $1, $2)")
            .bind(Uuid::from(history.installation))
            .bind(Uuid::from(history.timeline))
            .execute($pool)
            .await
            .unwrap();
        sqlx::query(
            "insert into observation_sources (source, generation, active) values ($1, $2, true)",
        )
        .bind(Uuid::from(series().source))
        .bind(Uuid::from(series().generation))
        .execute($pool)
        .await
        .unwrap();
    }};
}

macro_rules! check_previous {
    ($pool:expr, $schema:expr) => {{
        $schema.run($pool).await.unwrap();
        let record: (Uuid, Uuid) =
            sqlx::query_as("select installation, timeline from observation_owner")
                .fetch_one($pool)
                .await
                .unwrap();
        assert_eq!(
            record,
            (
                point().history.installation.into(),
                point().history.timeline.into()
            )
        );
        let generation: Uuid =
            sqlx::query_scalar("select generation from observation_sources where active")
                .fetch_one($pool)
                .await
                .unwrap();
        assert_eq!(generation, Uuid::from(series().generation));
    }};
}

async fn forward(db: Observations, archive: Published) {
    assert_eq!(
        db.active_generation(series().source).await,
        Ok(Some(series().generation))
    );
    let directory = private_directory();
    let peer = participant(&db, &directory);
    let grant = peer.grant(point(), OwnerAction::Capture);
    let report = peer.port.capture(&grant, point()).await.unwrap();
    assert_eq!(report.image.image.schema_version, SchemaVersion(8));
    assert_eq!(report.objects, archive.objects);
    archives::restored(&db, archive).await;
}

#[tokio::test]
async fn sqlite_recovers_forward_and_restores_a_separate_schema_five_copy() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);
    let live = sqlx::SqlitePool::connect_with(options).await.unwrap();
    SQLITE.run(&live).await.unwrap();
    seed!(&live);
    let before = before_upgrade(Database::sqlite(&live, &SQLITE)).await;
    let owner = Observations::sqlite(&path, point().history).await.unwrap();
    assert!(matches!(
        SQLITE.run(&live).await,
        Err(MigrateError::VersionMissing(6))
    ));
    let (_objects, archive) = archives::link(&owner).await;
    drop(owner);

    let copy = root.path().join("previous.db");
    tokio::fs::write(&copy, before).await.unwrap();
    let restored = sqlx::SqlitePool::connect_with(SqliteConnectOptions::new().filename(copy))
        .await
        .unwrap();
    check_previous!(&restored, SQLITE);
    forward(
        Observations::sqlite(&path, point().history).await.unwrap(),
        archive,
    )
    .await;
}

#[tokio::test]
async fn postgres_recovers_forward_and_restores_a_separate_schema_five_copy() {
    let live = test_support::postgres().await;
    POSTGRES.run(&live.pool).await.unwrap();
    seed!(&live.pool);
    let before = before_upgrade(Database::postgres(&live.pool, &POSTGRES)).await;
    let owner = Observations::postgres(&live.url, point().history)
        .await
        .unwrap();
    // Failed migration admission can leave a session advisory lock.
    // Don't return that connection to the pool before the forward restart.
    let mut old = live.pool.acquire().await.unwrap();
    assert!(matches!(
        POSTGRES.run(&mut *old).await,
        Err(MigrateError::VersionMissing(6))
    ));
    old.close().await.unwrap();
    let (_objects, archive) = archives::link(&owner).await;
    drop(owner);

    let restored = restore_export(&before, &POSTGRES).await;
    check_previous!(&restored.pool, POSTGRES);
    forward(
        Observations::postgres(&live.url, point().history)
            .await
            .unwrap(),
        archive,
    )
    .await;
}

// The schema-seven journal had no deadline or acknowledgement column.
// Seed a linked and an unlinked publication, not just an empty database.
macro_rules! legacy_archives {
    ($pool:expr, $dir:literal) => {{
        let previous = Migrator::with_migrations(
            sqlx::migrate!($dir).iter().take(7).cloned().collect(),
        );
        previous.run($pool).await.unwrap();
        seed!($pool);
        for (n, expired) in [(10, false), (20, true)] {
            let id = Uuid::from_u128(n);
            let mut plan = serde_json::to_value(archives::scheduled(id, None)).unwrap();
            plan.as_object_mut().unwrap().remove("expires_at");
            let objects = [Uuid::from_u128(n + 1), Uuid::from_u128(n + 2)];
            sqlx::query(
                "insert into observation_archives (id, kind, session_id, version, plan, objects, expired)
                 values ($1, 'drying', $2, 1, $3, $4, $5)",
            )
            .bind(id)
            .bind(id)
            .bind(serde_json::to_string(&plan).unwrap())
            .bind(serde_json::to_string(&objects).unwrap())
            .bind(expired)
            .execute($pool)
            .await
            .unwrap();
        }
        previous
    }};
}

async fn check_legacy(owner: &Observations) {
    let (grant, _) = prism3d_contracts::storage::objects_v1::bind_owner(Uuid::from_u128(4).into());
    let objects = archives::Objects::default();
    let port = owner.archives(&objects, &grant);
    let now = DateTime::<chrono::Utc>::MAX_UTC;
    assert_eq!(port.expire_due(now).await.unwrap(), None);
    assert_eq!(
        port.retry_release().await.unwrap(),
        Some(Uuid::from_u128(20))
    );
    assert_eq!(port.retry_release().await.unwrap(), None);
    let live = port.published(Uuid::from_u128(10)).await.unwrap();
    assert_eq!(live.plan.expires_at, None);
    let retired = archives::scheduled(Uuid::from_u128(20), None);
    let expected: Vec<_> = [21, 22]
        .into_iter()
        .zip(retired.frames)
        .map(|(n, frame)| {
            let id = Uuid::from_u128(n);
            prism3d_contracts::storage::objects_v1::ReleaseRequest {
                id: id.into(),
                reference: prism3d_contracts::storage::objects_v1::ObjectRef {
                    object: id.into(),
                    content: frame.content,
                },
            }
        })
        .collect();
    assert_eq!(objects.releases(), expected);
    let ids: Vec<_> = live.objects.iter().map(|r| Uuid::from(r.object)).collect();
    assert_eq!(ids, [Uuid::from_u128(11), Uuid::from_u128(12)]);
}

#[tokio::test]
async fn sqlite_preserves_unscheduled_archives_and_recovers_legacy_releases() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);
    let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
    let previous = legacy_archives!(&pool, "./migrations/sqlite");
    let owner = Observations::sqlite(&path, point().history).await.unwrap();
    check_legacy(&owner).await;
    assert!(matches!(
        previous.run(&pool).await,
        Err(MigrateError::VersionMissing(8))
    ));
}

#[tokio::test]
async fn postgres_preserves_unscheduled_archives_and_recovers_legacy_releases() {
    let root = test_support::postgres().await;
    let previous = legacy_archives!(&root.pool, "./migrations/postgres");
    let owner = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    check_legacy(&owner).await;
    let mut old = root.pool.acquire().await.unwrap();
    assert!(matches!(
        previous.run(&mut *old).await,
        Err(MigrateError::VersionMissing(8))
    ));
    old.close().await.unwrap();
}
