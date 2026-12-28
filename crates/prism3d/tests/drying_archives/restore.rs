//! Rehearse restoring only the records needed for the dryer decision.
//! No Observations replay or live inventory connection is available to the copy.

use std::os::unix::fs::PermissionsExt;

use filament_service::{Database, place_climate::archives::DryingCapture};
use prism3d_contracts::snapshots_v1::{History, OwnerAction, SchemaVersion, SnapshotKey};
use prism3d_snapshots::Config;
use serde_json::Value;

use super::{Workshop, id, ingest, inventory};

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
    let journal = completions(&owners.inventory).await;
    assert_eq!(journal.len(), 1);
    assert_eq!(journal[0].session_id, uuid::Uuid::from(sessions[0]));
    open_timer(&owners.inventory).await;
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
    assert_eq!(completions(&copy).await, journal);
    let pending: (uuid::Uuid, uuid::Uuid, i32, i32, f64) = inventory!(
        &copy,
        sqlx::query_as(
            "select t.revision,observation_id,ordered_start_submicro,observed_nanos,celsius
             from assisted_channel_temperatures t join dryer_sessions d on d.id=t.session_id
             where d.active"
        ),
        fetch_one
    );
    assert_eq!(pending, (id(27), id(29), 210, 987654321, 47.25));
    for run in expected {
        assert_eq!(
            DryingCapture::resolve(&copy, run.session()).await.unwrap(),
            Some(run)
        );
    }
}

async fn open_timer(db: &Database) {
    use uuid::Uuid;
    inventory!(db, sqlx::query(
        "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
         values ($1,$2,'temperature',$3,$4,$5,$6,'2025-01-01T00:01:40.000000Z')"
    ).bind(id::<Uuid>(4)).bind(id::<Uuid>(27)).bind(id::<Uuid>(6)).bind(id::<Uuid>(7))
        .bind(id::<Uuid>(30)).bind(id::<Uuid>(31)), execute);
    inventory!(db, sqlx::query(
        "insert into dryer_sessions
         (place_id,id,started_at,active,target_seconds,target_temperature_celsius,ordered_start_submicro)
         values ($1,$2,'2025-01-01T00:02:00.000000Z',true,3600,55,210)"
    ).bind(id::<Uuid>(4)).bind(id::<Uuid>(28)), execute);
    inventory!(
        db,
        sqlx::query(
            "insert into assisted_channel_temperatures
         (session_id,revision,observation_id,observed_seconds,observed_nanos,celsius)
         values ($1,$2,$3,1735689721,987654321,47.25)"
        )
        .bind(id::<Uuid>(28))
        .bind(id::<Uuid>(27))
        .bind(id::<Uuid>(29)),
        execute
    );
}

#[derive(Debug, PartialEq, sqlx::FromRow)]
struct Recorded {
    session_id: uuid::Uuid,
    position: i64,
    revision: i64,
    tail: i64,
    floor: i64,
    source: uuid::Uuid,
    generation: uuid::Uuid,
}

async fn completions(db: &Database) -> Vec<Recorded> {
    inventory!(
        db,
        sqlx::query_as(
            "select c.session_id,c.position,c.revision,s.tail,s.floor,h.source,h.generation
             from dryer_completions c join dryer_completion_streams s using (place_id)
             join dryer_completion_versions v using (session_id,revision)
             cross join filament_inventory_history h order by c.position"
        ),
        fetch_all
    )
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
    assert_eq!(image.image.schema_version, SchemaVersion(6));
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
    // Import the captured stream, not new positions in arbitrary export order.
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "alter table places disable trigger create_dryer_stream;
         alter table dryer_sessions disable trigger record_dryer_completion;
         delete from filament_inventory_history;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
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
            .execute(&mut *tx)
            .await
            .unwrap();
        }};
    }
    restore!("places");
    restore!("place_channels");
    restore!("dryer_sessions");
    restore!("assisted_channel_temperatures");
    restore!("filament_inventory_history");
    restore!("dryer_completion_streams");
    restore!("dryer_completion_versions");
    restore!("dryer_completions");
    sqlx::raw_sql(
        "set constraints all immediate;
         alter table dryer_sessions enable trigger record_dryer_completion;
         alter table places enable trigger create_dryer_stream;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}
