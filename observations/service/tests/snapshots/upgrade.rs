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
    assert_eq!(report.image.image.schema_version, SchemaVersion(7));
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
