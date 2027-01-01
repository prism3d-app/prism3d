//! The fresh inventory baseline is independent of a release's Host and Machines.

use filament_service::{Database, place_climate::archives::DryingCapture};
use sqlx::migrate::{MigrateError, Migrator};
use uuid::Uuid;

use crate::{owner_sql, support::OwnerDatabase};

pub(super) async fn relation_exists(db: &Database, name: &str) -> bool {
    match db {
        Database::Postgres(pool) => sqlx::query_scalar("select to_regclass($1) is not null")
            .bind(name)
            .fetch_one(pool)
            .await,
        Database::Sqlite(pool) => sqlx::query_scalar(
            "select exists(select 1 from sqlite_schema where name = $1 and type in ('table', 'view'))",
        )
        .bind(name)
        .fetch_one(pool)
        .await,
    }
    .expect("look up Filament schema")
}

async fn history(db: &Database) -> Vec<(i64, Vec<u8>, bool)> {
    owner_sql!(
        db,
        sqlx::query_as("select version, checksum, success from _sqlx_migrations order by version"),
        fetch_all
    )
    .expect("Filament history")
}

#[tokio::test]
async fn upgrading_keeps_print_attribution_without_inventing_material_evidence() {
    let inventory = OwnerDatabase::fresh().await;
    let db = &inventory.pool;
    let previous = |all: Migrator| Migrator::with_migrations(all.iter().take(6).cloned().collect());
    match db {
        Database::Postgres(pool) => {
            previous(sqlx::migrate!("./migrations/postgres"))
                .run(pool)
                .await
        }
        Database::Sqlite(pool) => {
            previous(sqlx::migrate!("./migrations/sqlite"))
                .run(pool)
                .await
        }
    }
    .unwrap();
    let job = Uuid::new_v4();
    let fact = Uuid::new_v4();
    let revision = Uuid::new_v4();
    owner_sql!(
        db,
        sqlx::query("insert into spool_prints (job_id,holder,position,usage_fact,attribution_revision) values ($1,'ams:0',1,$2,$3)")
            .bind(job).bind(fact).bind(revision),
        execute
    ).unwrap();

    db.migrate().await.unwrap();
    let saved: (Uuid, Uuid, bool) = owner_sql!(
        db,
        sqlx::query_as(
            "select usage_fact, attribution_revision, wear_material is null from spool_prints where job_id = $1"
        ).bind(job),
        fetch_one
    ).unwrap();
    assert_eq!(saved, (fact, revision, true));
}

#[tokio::test]
async fn upgrading_keeps_session_history_without_claiming_exact_detector_times() {
    let inventory = OwnerDatabase::fresh().await;
    let db = &inventory.pool;
    let previous = |all: Migrator| Migrator::with_migrations(all.iter().take(3).cloned().collect());
    match db {
        Database::Postgres(pool) => {
            previous(sqlx::migrate!("./migrations/postgres"))
                .run(pool)
                .await
        }
        Database::Sqlite(pool) => {
            previous(sqlx::migrate!("./migrations/sqlite"))
                .run(pool)
                .await
        }
    }
    .unwrap();
    seed_inventory(db).await.unwrap();
    let place = Uuid::from_u128(1);
    let session = Uuid::from_u128(5);
    let meter = Uuid::from_u128(6);
    owner_sql!(db, sqlx::query(
        "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
         values ($1,$2,'power',$3,$4,$5,$6,'2026-01-01T00:00:00.000000Z')")
        .bind(place).bind(meter).bind(Uuid::from_u128(7)).bind(Uuid::from_u128(8))
        .bind(Uuid::from_u128(9)).bind(Uuid::from_u128(10)), execute).unwrap();
    owner_sql!(db, sqlx::query(
        "insert into dryer_sessions (id,place_id,meter_revision,detected_start,started_at,last_reading,reason)
         values ($1,$2,$3,'2026-01-01T00:01:00.000000Z','2026-01-01T00:01:00.000000Z',
                 '2026-01-01T00:01:30.000000Z','interrupted')")
        .bind(session).bind(place).bind(meter), execute).unwrap();
    db.migrate().await.unwrap();
    let saved: (Uuid, Uuid, bool) = owner_sql!(
        db,
        sqlx::query_as("select id,meter_revision,detector_edges is null from dryer_sessions"),
        fetch_one
    )
    .unwrap();
    assert_eq!(saved, (session, meter, true));
    assert_eq!(
        DryingCapture::resolve(db, session.into()).await.unwrap(),
        None
    );
}

#[tokio::test]
async fn old_completions_get_no_synthetic_order_and_their_first_edit_is_a_correction() {
    let inventory = OwnerDatabase::fresh().await;
    let db = &inventory.pool;
    let prior = |all: Migrator| Migrator::with_migrations(all.iter().take(4).cloned().collect());
    let old = async || match db {
        Database::Postgres(pool) => {
            prior(sqlx::migrate!("./migrations/postgres"))
                .run(pool)
                .await
        }
        Database::Sqlite(pool) => prior(sqlx::migrate!("./migrations/sqlite")).run(pool).await,
    };
    old().await.unwrap();
    seed_inventory(db).await.unwrap();
    let session = Uuid::from_u128(5);
    owner_sql!(
        db,
        sqlx::query(
            "insert into dryer_sessions (id,place_id,started_at,ended_at,detected_start)
         values ($1,$2,'2026-01-01T00:00:00Z','2026-01-01T00:30:00Z','2026-01-01T00:00:00Z')"
        )
        .bind(session)
        .bind(Uuid::from_u128(1)),
        execute
    )
    .unwrap();
    db.migrate().await.unwrap();
    let tail: i64 = owner_sql!(
        db,
        sqlx::query_scalar("select tail from dryer_completion_streams"),
        fetch_one
    )
    .unwrap();
    assert_eq!(tail, 0);
    owner_sql!(
        db,
        sqlx::query("update dryer_sessions set ended_at='2026-01-01T00:25:00Z' where id=$1")
            .bind(session),
        execute
    )
    .unwrap();
    let event: (Uuid, i64, i64) = owner_sql!(
        db,
        sqlx::query_as("select session_id,position,revision from dryer_completions"),
        fetch_one
    )
    .unwrap();
    assert_eq!(event, (session, 1, 2));
    assert!(matches!(old().await, Err(MigrateError::VersionMissing(5))));
}

#[tokio::test]
async fn upgrading_an_open_timer_preserves_legacy_samples_without_assigning_a_channel() {
    let inventory = OwnerDatabase::fresh().await;
    let db = &inventory.pool;
    let prior = |all: Migrator| Migrator::with_migrations(all.iter().take(5).cloned().collect());
    let old = async || match db {
        Database::Postgres(pool) => {
            prior(sqlx::migrate!("./migrations/postgres"))
                .run(pool)
                .await
        }
        Database::Sqlite(pool) => prior(sqlx::migrate!("./migrations/sqlite")).run(pool).await,
    };
    old().await.unwrap();
    seed_inventory(db).await.unwrap();
    let session = Uuid::from_u128(5);
    owner_sql!(db, sqlx::query(
        "insert into dryer_sessions (id,place_id,started_at,active,target_temperature_celsius,target_seconds)
         values ($1,$2,'2026-01-01T00:00:00.000000Z',true,55,3600)"
    ).bind(session).bind(Uuid::from_u128(1)),execute).unwrap();
    owner_sql!(
        db,
        sqlx::query(
            "insert into assisted_temperatures (session_id,observed_at,celsius)
         values ($1,'2026-01-01T00:01:00.000000Z',47.5)"
        )
        .bind(session),
        execute
    )
    .unwrap();
    db.migrate().await.unwrap();
    let stored: (Uuid, Option<i32>, f64, i64) = owner_sql!(
        db,
        sqlx::query_as(
            "select id,ordered_start_submicro,celsius,
            (select count(*) from assisted_channel_temperatures)
            from dryer_sessions d join assisted_temperatures t on d.id=t.session_id where active"
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(stored, (session, None, 47.5, 0));
    assert!(matches!(old().await, Err(MigrateError::VersionMissing(6))));
}

#[tokio::test]
async fn the_inventory_baseline_creates_one_history_without_registering_peer_tables() {
    let inventory = OwnerDatabase::fresh().await;
    let pool = &inventory.pool;
    pool.migrate().await.unwrap();
    let rows = history(pool).await;
    assert_eq!(rows.len(), 6);
    assert_eq!((rows[0].0, rows[0].2), (1, true));
    assert_eq!((rows[1].0, rows[1].2), (2, true));
    assert_eq!((rows[2].0, rows[2].2), (3, true));
    assert_eq!((rows[3].0, rows[3].2), (4, true));
    assert_eq!((rows[4].0, rows[4].2), (5, true));
    assert_eq!((rows[5].0, rows[5].2), (6, true));
    for name in [
        "assisted_channel_temperatures",
        "dryer_completion_streams",
        "dryer_completion_versions",
        "dryer_completions",
        "place_channels",
        "filament_notices",
        "places",
        "filament_places",
        "spools",
        "spool_tags",
        "spool_prints",
        "api_clients",
        "drying_entries",
        "dryer_sessions",
        "place_sensor_observations",
        "filament_occupancy_evidence",
        "filament_ledger_receipts",
    ] {
        assert!(relation_exists(pool, name).await, "{name}");
    }
    for name in [
        "_filament_migrations",
        "profiles",
        "sign_in_policy",
        "ai_providers",
        "home_assistant_connection",
        "home_assistant_source",
        "printers",
        "jobs",
    ] {
        assert!(!relation_exists(pool, name).await, "{name}");
    }
}

async fn seed_inventory(pool: &Database) -> sqlx::Result<()> {
    let place = Uuid::from_u128(1);
    let spool = Uuid::from_u128(2);
    let entry = Uuid::from_u128(3);
    owner_sql!(
        pool,
        sqlx::query(
            "insert into places (id, kind, name, code) values ($1, 'dryer', 'Dry box', 'DRY')"
        )
        .bind(place),
        execute
    )?;
    owner_sql!(
        pool,
        sqlx::query("insert into spools (id, place_id, remaining_weight_grams, starting_weight_grams, bought_as, code)
                    values ($1, $2, 750, 1000, 'spool', 'K7Q2M')")
            .bind(spool)
            .bind(place),
        execute
    )?;
    owner_sql!(
        pool,
        sqlx::query(
            "insert into spool_tags (id, spool_id, kind, value) values ($1, $2, 'nfc', 'ABCD')"
        )
        .bind(Uuid::from_u128(4))
        .bind(spool),
        execute
    )?;
    owner_sql!(
        pool,
        sqlx::query(
            "insert into drying_entries (id, place_id, started_at, duration_seconds)
                    values ($1, $2, '2026-01-01T00:00:00.000000Z', 3600)"
        )
        .bind(entry)
        .bind(place),
        execute
    )?;
    owner_sql!(
        pool,
        sqlx::query("insert into drying_entry_spools (drying_entry_id, spool_id) values ($1, $2)")
            .bind(entry)
            .bind(spool),
        execute
    )?;
    Ok(())
}

#[tokio::test]
async fn a_second_start_preserves_inventory_codes_tags_and_drying_history() {
    let inventory = OwnerDatabase::fresh().await;
    let pool = &inventory.pool;
    pool.migrate().await.unwrap();
    let baseline = history(pool).await;
    seed_inventory(pool).await.unwrap();

    let settings = crate::support::settings(&inventory, "/nonexistent/catalog".into());
    let (listener, router) = filament_service::start(&settings).await.unwrap();
    drop((listener, router));
    let restart = settings.database.open().await.unwrap();
    assert_eq!(restart.engine(), pool.engine());
    assert_eq!(history(&restart).await, baseline);
    let records: Vec<(String, i64, i32, String, String)> = owner_sql!(
        &restart,
        sqlx::query_as(
            "select p.name, d.duration_seconds, cast(s.remaining_weight_grams as integer), s.code, p.code
             from drying_entries d join filament_places p on p.id = d.place_id
             join drying_entry_spools ds on ds.drying_entry_id = d.id
             join spools s on s.id = ds.spool_id
             join spool_tags t on t.spool_id = s.id where t.value = 'ABCD'",
        ),
        fetch_all
    )
    .unwrap();
    assert_eq!(
        records,
        [("Dry box".into(), 3600, 750, "K7Q2M".into(), "DRY".into())]
    );
}

#[tokio::test]
async fn an_incompatible_checksum_refuses_start_without_leaving_the_database_locked() {
    let inventory = OwnerDatabase::fresh().await;
    let pool = &inventory.pool;
    pool.migrate().await.unwrap();
    let original = history(pool).await;
    let checksum = &original[0].1;
    const SET_CHECKSUM: &str = "update _sqlx_migrations set checksum = $1 where version = 1";
    owner_sql!(pool, sqlx::query(SET_CHECKSUM).bind(&[] as &[u8]), execute).unwrap();
    assert!(matches!(
        pool.migrate().await,
        Err(MigrateError::VersionMismatch(1))
    ));
    owner_sql!(pool, sqlx::query(SET_CHECKSUM).bind(checksum), execute).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), pool.migrate())
        .await
        .expect("the original failure did not keep the migration lock")
        .unwrap();
    assert_eq!(history(pool).await, original);
}
