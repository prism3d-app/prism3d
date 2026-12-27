//! Rehearse restoring only the records needed for the dryer decision.
//! No Observations replay or live inventory connection is available to the copy.

use std::os::unix::fs::PermissionsExt;

use filament_service::{Database, place_climate::archives::DryingCapture};
use prism3d_contracts::snapshots_v1::{History, OwnerAction, SchemaVersion, SnapshotKey};
use prism3d_snapshots::Config;
use serde_json::Value;

use super::{Workshop, id, ingest};

#[tokio::test]
async fn the_filament_image_preserves_exact_detector_edges_without_replay() {
    let workshop = Workshop::new().await;
    let owners = workshop.open().await;
    ingest(&workshop, &owners).await;
    let sessions = workshop.drain(&owners).await;
    let mut expected = Vec::new();
    for session in sessions {
        expected.push(
            DryingCapture::resolve(&owners.inventory, session)
                .await
                .unwrap()
                .unwrap(),
        );
    }
    let bytes = image(&owners.inventory).await;
    owners.close_inventory().await;
    let directory = tempfile::tempdir().unwrap();
    let postgres;
    let copy = match owners.inventory {
        Database::Sqlite(_) => {
            let path = directory.path().join("copy.sqlite");
            tokio::fs::write(&path, bytes).await.unwrap();
            Database::connect(None, &path).await.unwrap()
        }
        Database::Postgres(_) => {
            postgres = test_support::postgres().await;
            restore(&postgres.pool, &bytes).await;
            Database::Postgres(postgres.pool.clone())
        }
    };
    copy.migrate().await.unwrap();
    for run in expected {
        assert_eq!(
            DryingCapture::resolve(&copy, run.session()).await.unwrap(),
            Some(run)
        );
    }
}

async fn image(db: &Database) -> Vec<u8> {
    let directory = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let owner = db.snapshot(Config {
        namespace: id(25),
        directory: directory.path().canonicalize().unwrap(),
        requirements: vec![],
    });
    let key = SnapshotKey {
        history: History {
            installation: id(1),
            timeline: id(2),
        },
        id: id(26),
    };
    let capture = owner.grant(key, OwnerAction::Capture);
    let image = owner.port.capture(&capture, key).await.unwrap().image;
    assert_eq!(image.image.schema_version, SchemaVersion(4));
    let open = owner.grant(key, OwnerAction::Open(image));
    let mut reader = owner.port.open_image(&open, key, image).await.unwrap();
    let mut data = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let n = reader.read(&mut buffer).await.unwrap();
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..n]);
    }
    owner
        .port
        .release(&owner.grant(key, OwnerAction::Release), key)
        .await
        .unwrap();
    data
}

async fn restore(pool: &sqlx::PgPool, bytes: &[u8]) {
    filament_service::migrate(pool).await.unwrap();
    let rows: Vec<(String, Value)> = std::str::from_utf8(bytes)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    macro_rules! restore {
        ($table:literal) => {{
            let selected: Vec<_> = rows
                .iter()
                .filter(|(name, _)| name == $table)
                .map(|(_, row)| row)
                .collect();
            sqlx::query(concat!(
                "insert into ",
                $table,
                " select * from json_populate_recordset(null::",
                $table,
                ", $1::json) on conflict do nothing"
            ))
            .bind(serde_json::to_string(&selected).unwrap())
            .execute(pool)
            .await
            .unwrap();
        }};
    }
    restore!("places");
    restore!("place_channels");
    restore!("dryer_sessions");
}
