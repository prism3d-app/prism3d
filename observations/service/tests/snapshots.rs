use std::num::NonZeroU32;

use chrono::DateTime;
use prism3d_contracts::observations::capture_v1::retention::{Buffer, Rule, Target};
use prism3d_contracts::observations::capture_v1::{Consumer, Phase, Purpose, Sampling};
use prism3d_contracts::observations::measurements_v1::{
    BindingScope, Capability, CoverageGap, Finite, GapReason, HistoryReader, Observation,
    ProducerGrant, Quality, ReadPurpose, Reading, ReplayReader, Resource, ResourceOwner, Series,
    TimeRange, bind_reader,
};
use prism3d_contracts::snapshots_v1::{
    DatabaseFormat, ExternalRequirement, History, Module, OwnerAction, OwnerImage, OwnerVersion,
    SchemaVersion, SnapshotError, SnapshotKey,
};
use prism3d_observations::{
    GraphExpiry, Observations, PrinterRelease, StartError,
    archive::Published,
    capture::{Receipt, Recorder},
};
use prism3d_snapshots::{Config, Participant};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};
use tempfile::TempDir;
use uuid::Uuid;

#[path = "snapshots/archives.rs"]
mod archives;
#[path = "snapshots/dryer.rs"]
mod dryer;
#[path = "capture/host.rs"]
mod host;
#[path = "snapshots/upgrade.rs"]
mod upgrade;

fn point() -> SnapshotKey {
    SnapshotKey {
        history: History {
            installation: Uuid::from_u128(1).into(),
            timeline: Uuid::from_u128(2).into(),
        },
        id: Uuid::from_u128(3).into(),
    }
}

fn private_directory() -> TempDir {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir().unwrap()
}

fn participant(owner: &Observations, directory: &TempDir) -> Participant {
    owner.snapshot(Config {
        namespace: Uuid::from_u128(4).into(),
        directory: directory.path().canonicalize().unwrap(),
        requirements: vec![ExternalRequirement::Data(Uuid::from_u128(16).into())],
    })
}

async fn capture(owner: &Participant, format: DatabaseFormat, archive: &Published) -> OwnerImage {
    let key = point();
    let grant = owner.grant(key, OwnerAction::Capture);
    let other = SnapshotKey {
        id: Uuid::from_u128(11).into(),
        ..key
    };
    assert_eq!(
        owner.port.capture(&grant, other).await,
        Err(SnapshotError::Forbidden)
    );
    let report = owner.port.capture(&grant, key).await.unwrap();
    let image = report.image;
    assert_eq!(report.key, key);
    assert_eq!(image.owner, owner.owner);
    assert_eq!(image.owner.module, Module::Observations);
    assert_eq!(image.owner.namespace, Uuid::from_u128(4).into());
    assert_eq!(image.image.owner_version, OwnerVersion(1));
    assert_eq!(image.image.schema_version, SchemaVersion(8));
    assert_eq!(image.image.format, format);
    assert_eq!(report.objects, archive.objects);
    assert_eq!(
        report.requirements,
        [ExternalRequirement::Data(Uuid::from_u128(16).into())]
    );
    image
}

async fn rejects_foreign_keys(owner: &Participant, image: OwnerImage) {
    let key = point();
    let other = History {
        installation: Uuid::from_u128(12).into(),
        ..key.history
    };
    let rotated = History {
        timeline: Uuid::from_u128(13).into(),
        ..key.history
    };
    for (history, refusal) in [
        (other, SnapshotError::Missing),
        (rotated, SnapshotError::Diverged),
    ] {
        let foreign = SnapshotKey { history, ..key };
        let wrong = owner.grant(key, OwnerAction::Capture);
        assert_eq!(
            owner.port.capture(&wrong, foreign).await,
            Err(SnapshotError::Forbidden)
        );
        let capture = owner.grant(foreign, OwnerAction::Capture);
        assert_eq!(owner.port.capture(&capture, foreign).await, Err(refusal));
        let open = owner.grant(foreign, OwnerAction::Open(image));
        assert_eq!(
            owner.port.open_image(&open, foreign, image).await.err(),
            Some(refusal)
        );
        let release = owner.grant(foreign, OwnerAction::Release);
        assert_eq!(owner.port.release(&release, foreign).await, Err(refusal));
    }
}

fn series() -> Series {
    Series {
        source: Uuid::from_u128(5).into(),
        generation: Uuid::from_u128(6).into(),
        device: Uuid::from_u128(7).into(),
        channel: Uuid::from_u128(8).into(),
        capability: Capability::Temperature,
    }
}

async fn start_capture(owner: &Observations) -> (Recorder, ProducerGrant) {
    let series = series();
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let (mut writer, admin) = host::recorder(owner).await;
    let mut edit = writer.policy().settings(&admin).await.unwrap();
    edit.configuration.retention = vec![Rule {
        target: Target::Workshop,
        graph: Some(
            prism3d_observations::GraphPolicy::new(vec![], Some(chrono::TimeDelta::seconds(73)))
                .unwrap(),
        ),
        pre_event: Some(Buffer {
            seconds: 16.try_into().unwrap(),
            max_records: 2.try_into().unwrap(),
        }),
    }]
    .try_into()
    .unwrap();
    for purpose in [Purpose::History, Purpose::Detector] {
        edit.configuration
            .workshop
            .insert((Phase::Print, purpose), Sampling::Full);
    }
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::History), Sampling::Full);
    let start = DateTime::from_timestamp(99, 0).unwrap();
    writer.apply(&admin, edit, start).await.unwrap();
    release_fan(owner, &mut writer).await;
    let consumer = Consumer {
        scope: BindingScope {
            from: start,
            ..machine()
        },
        requirements: vec![],
    };
    let producer = writer
        .register(series, vec![consumer], Phase::Print, start)
        .await
        .unwrap();
    (writer, producer)
}

fn fan() -> BindingScope {
    BindingScope {
        series: Series {
            source: Uuid::from_u128(91).into(),
            capability: Capability::FanSpeed,
            ..series()
        },
        ..machine()
    }
}

async fn release_fan(owner: &Observations, writer: &mut Recorder) {
    let scope = fan();
    let series = scope.series;
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let consumer = Consumer {
        scope,
        requirements: vec![],
    };
    let grant = writer
        .register(series, vec![consumer], Phase::Idle, scope.from)
        .await
        .unwrap();
    let sample = Observation {
        series,
        id: Uuid::from_u128(92).into(),
        observed_at: scope.from,
        reading: Reading::Unavailable,
    };
    assert_eq!(writer.submit(&grant, sample).await, Ok(Receipt::Committed));
    let before = DateTime::from_timestamp(100, 1).unwrap();
    writer.retire(series, before).await.unwrap();
    owner
        .expire_graph(scope.into(), GraphExpiry::Clear)
        .await
        .unwrap();
    owner
        .activate(
            series.source,
            Some(series.generation),
            Uuid::from_u128(93).into(),
        )
        .await
        .unwrap();
    let decision = PrinterRelease {
        series,
        before,
        all_consumers: &[scope.into()],
    };
    assert_eq!(owner.reclaim_printer(decision).await, Ok(1));
}

async fn check_fan(copy: &Observations) {
    // A fresh grant with no per-binding expiry must still see the released
    // prefix. Retrying the original release against the image is a no-op.
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = copy.reader(access);
    let scope = BindingScope {
        revision: Uuid::from_u128(94).into(),
        ..fan()
    };
    let graph = issuer.issue(scope, ReadPurpose::History).unwrap();
    let over = TimeRange::new(scope.from, DateTime::from_timestamp(100, 1).unwrap()).unwrap();
    let slice = reader.range(&graph, over, NonZeroU32::MIN).await.unwrap();
    assert_eq!(
        slice.gaps,
        [CoverageGap {
            over,
            reason: GapReason::Expired
        }]
    );
    let decision = PrinterRelease {
        series: scope.series,
        before: over.end(),
        all_consumers: &[fan().into()],
    };
    assert_eq!(copy.reclaim_printer(decision).await, Ok(0));
}

async fn captured_readings(owner: &Observations, format: DatabaseFormat) -> (Vec<u8>, Published) {
    let series = series();
    let (mut writer, producer) = start_capture(owner).await;
    let sample = |id, seconds, value| Observation {
        series,
        id: Uuid::from_u128(id).into(),
        observed_at: DateTime::from_timestamp(seconds, 0).unwrap(),
        reading: Reading::Available {
            value: Finite::new(value).unwrap(),
            target: None,
            quality: Quality::Measured,
        },
    };
    assert_eq!(
        writer.submit(&producer, sample(9, 100, 21.5)).await,
        Ok(Receipt::Committed)
    );
    let before = dryer::at_capture();
    dryer::submit(owner, before.input).await;
    owner
        .expire_graph(
            machine().into(),
            GraphExpiry::Before(DateTime::from_timestamp(100, 1).unwrap()),
        )
        .await
        .unwrap();

    let (objects, archive) = archives::link(owner).await;
    let directory = private_directory();
    let first = participant(owner, &directory);
    let image = capture(&first, format, &archive).await;
    archives::expire(owner, &objects).await;
    rejects_foreign_keys(&first, image).await;
    owner
        .expire_graph(machine().into(), GraphExpiry::Clear)
        .await
        .unwrap();
    assert_eq!(
        writer.submit(&producer, sample(10, 101, 25.0)).await,
        Ok(Receipt::Committed)
    );
    writer
        .retire(series, DateTime::from_timestamp(102, 0).unwrap())
        .await
        .unwrap();
    let after = dryer::after_capture();
    dryer::submit(owner, after.input).await;
    dryer::check_replay(owner, &[before, after]).await;

    (reopen_cut(owner, first, &directory, image).await, archive)
}

async fn reopen_cut(
    owner: &Observations,
    first: Participant,
    directory: &TempDir,
    image: OwnerImage,
) -> Vec<u8> {
    let key = point();
    let stale = first.grant(key, OwnerAction::Open(image));
    drop(first);
    let rebound = participant(owner, directory);
    assert_eq!(
        rebound.port.open_image(&stale, key, image).await.err(),
        Some(SnapshotError::Forbidden)
    );
    // Retrying capture must not replace the sealed cut with the later writes.
    let retry = rebound.grant(key, OwnerAction::Capture);
    assert_eq!(
        rebound.port.capture(&retry, key).await,
        Err(SnapshotError::ExportFailed)
    );
    copy_and_release(&rebound, image).await
}

async fn copy_and_release(owner: &Participant, image: OwnerImage) -> Vec<u8> {
    let key = point();
    let open = owner.grant(key, OwnerAction::Open(image));
    assert_eq!(
        owner.port.release(&open, key).await,
        Err(SnapshotError::Forbidden)
    );
    let mut reader = owner.port.open_image(&open, key, image).await.unwrap();
    let release = owner.grant(key, OwnerAction::Release);
    owner.port.release(&release, key).await.unwrap();
    owner.port.release(&release, key).await.unwrap();
    assert_eq!(
        owner.port.open_image(&open, key, image).await.err(),
        Some(SnapshotError::Unverified)
    );
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let n = reader.read(&mut buffer).await.unwrap();
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
    assert_eq!(
        u64::try_from(bytes.len()).unwrap(),
        image.image.content.bytes
    );
    bytes
}

fn rotated() -> History {
    History {
        timeline: Uuid::from_u128(12).into(),
        ..point().history
    }
}

fn machine() -> BindingScope {
    BindingScope {
        resource: Resource::Machine(Uuid::from_u128(14).into()),
        revision: Uuid::from_u128(15).into(),
        series: series(),
        from: DateTime::from_timestamp(100, 0).unwrap(),
        until: None,
    }
}

// Inspect only in an isolated fixture. The restored IDs are not permission
// to use the old database in a deployment that has already moved on.
async fn check_cut(copy: &Observations, archive: Published) {
    archives::restored(copy, archive).await;
    check_fan(copy).await;
    let (capture, admin) = host::recorder(copy).await;
    let config = capture
        .policy()
        .settings(&admin)
        .await
        .unwrap()
        .configuration;
    assert_eq!(
        config.workshop[&(Phase::Print, Purpose::Detector)],
        Sampling::Full
    );
    let bounds = config.retention.get(Target::Workshop).unwrap();
    assert_eq!(
        bounds.graph.as_ref().unwrap().retention(),
        Some(chrono::TimeDelta::seconds(73))
    );
    assert_eq!(bounds.pre_event.unwrap().seconds.get(), 16);
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let scope = machine();
    let reader = copy.reader(access);
    let graph = issuer.issue(scope, ReadPurpose::History).unwrap();
    let range = prism3d_contracts::observations::measurements_v1::TimeRange::new(
        scope.from,
        DateTime::from_timestamp(101, 0).unwrap(),
    )
    .unwrap();
    let slice = reader.range(&graph, range, NonZeroU32::MIN).await.unwrap();
    assert_eq!(
        slice.gaps[0].over.end(),
        DateTime::from_timestamp(100, 1).unwrap()
    );
    assert!(slice.points.is_empty());
    let grant = issuer.issue(scope, ReadPurpose::Recovery).unwrap();
    let page = reader
        .catch_up(&grant, None, NonZeroU32::MAX)
        .await
        .unwrap();
    assert_eq!(page.next().position, 1);
    assert!(!page.more());
    assert_eq!(page.inputs()[0].observation.id, Uuid::from_u128(9).into());
    assert_eq!(
        copy.active_generation(series().source).await,
        Ok(Some(series().generation))
    );
    dryer::check_replay(copy, &[dryer::at_capture()]).await;
}

#[tokio::test]
async fn sqlite_private_backup_keeps_only_the_reading_and_dryer_input_at_capture() {
    let db = tempfile::tempdir().unwrap();
    let path = db.path().join("live.db");
    let owner = Observations::sqlite(&path, point().history).await.unwrap();
    let (bytes, archive) = captured_readings(&owner, DatabaseFormat::SqliteOnlineBackup).await;
    let copy = db.path().join("copy.db");
    tokio::fs::write(&copy, bytes).await.unwrap();
    assert!(matches!(
        Observations::sqlite(&copy, rotated()).await,
        Err(StartError::DifferentHistory)
    ));
    check_cut(
        &Observations::sqlite(&copy, point().history).await.unwrap(),
        archive,
    )
    .await;
    for (file, expected) in [(copy, vec![21.5]), (path, vec![21.5, 25.0])] {
        let mut conn = SqliteConnectOptions::new()
            .filename(file)
            .read_only(true)
            .connect()
            .await
            .unwrap();
        let values: Vec<f64> = sqlx::query_scalar("select value from observations order by value")
            .fetch_all(&mut conn)
            .await
            .unwrap();
        assert_eq!(values, expected);
    }
}

fn exported_rows(bytes: &[u8]) -> std::collections::HashMap<String, Vec<serde_json::Value>> {
    let mut tables = std::collections::HashMap::<String, Vec<serde_json::Value>>::new();
    for line in std::str::from_utf8(bytes).unwrap().lines() {
        let (table, row) = serde_json::from_str(line).unwrap();
        tables.entry(table).or_default().push(row);
    }
    tables
}

// Load the fixture's known relations in dependency order, not line order.
// Only literal table names enter SQL; PostgreSQL decodes its own row types.
async fn restore_export(
    bytes: &[u8],
    migrations: &sqlx::migrate::Migrator,
) -> test_support::Postgres {
    let db = test_support::postgres().await;
    migrations.run(&db.pool).await.unwrap();
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::query("delete from _sqlx_migrations")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("delete from capture_policy")
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut tables = exported_rows(bytes);
    macro_rules! restore {
        ($table:literal) => {{
            let rows = tables.remove($table).unwrap();
            sqlx::query(concat!(
                "insert into ",
                $table,
                " select * from json_populate_recordset(null::",
                $table,
                ", $1::json)"
            ))
            .bind(serde_json::to_string(&rows).unwrap())
            .execute(&mut *tx)
            .await
            .unwrap();
        }};
    }
    restore!("_sqlx_migrations");
    restore!("observation_owner");
    restore!("observation_sources");
    restore!("capture_policy");
    // Only the schema-six fixture populates the remaining relations.
    if migrations.version_exists(6) {
        restore!("observation_series");
        restore!("observations");
        restore!("dryer_streams");
        restore!("dryer_inputs");
        restore!("graph_retention");
        restore!("capture_windows");
        restore!("observation_archives");
    }
    assert!(tables.is_empty());
    tx.commit().await.unwrap();
    db
}

#[tokio::test]
async fn postgres_private_export_keeps_only_the_reading_and_dryer_input_at_capture() {
    let db = test_support::postgres().await;
    let owner = Observations::postgres(&db.url, point().history)
        .await
        .unwrap();
    let (bytes, archive) = captured_readings(&owner, DatabaseFormat::PostgresExport).await;
    let copy = restore_export(&bytes, &sqlx::migrate!("./migrations/postgres")).await;
    assert!(matches!(
        Observations::postgres(&copy.url, rotated()).await,
        Err(StartError::DifferentHistory)
    ));
    check_cut(
        &Observations::postgres(&copy.url, point().history)
            .await
            .unwrap(),
        archive,
    )
    .await;
    let values: Vec<f64> = sqlx::query_scalar("select value from observations order by value")
        .fetch_all(&copy.pool)
        .await
        .unwrap();
    assert_eq!(values, [21.5]);
    let live: Vec<f64> = sqlx::query_scalar("select value from observations order by value")
        .fetch_all(&db.pool)
        .await
        .unwrap();
    assert_eq!(live, [21.5, 25.0]);
}

async fn refuses_incomplete_export(observations: &Observations) {
    let directory = private_directory();
    let owner = participant(observations, &directory);
    let capture = owner.grant(point(), OwnerAction::Capture);
    assert_eq!(
        owner.port.capture(&capture, point()).await,
        Err(SnapshotError::ExportFailed)
    );
    // Interrupt cleanup after the failed export. Rebinding must not grant
    // the old process authority or strand its partial files.
    let stale = owner.grant(point(), OwnerAction::Release);
    drop(owner);
    let mut staged = tokio::fs::read_dir(directory.path()).await.unwrap();
    assert!(staged.next_entry().await.unwrap().is_some());
    let rebound = participant(observations, &directory);
    assert_eq!(
        rebound.port.release(&stale, point()).await,
        Err(SnapshotError::Forbidden)
    );
    let release = rebound.grant(point(), OwnerAction::Release);
    rebound.port.release(&release, point()).await.unwrap();
    let mut staged = tokio::fs::read_dir(directory.path()).await.unwrap();
    assert!(staged.next_entry().await.unwrap().is_none());
}

#[tokio::test]
async fn sqlite_refuses_to_export_without_the_observations_table() {
    let db = tempfile::tempdir().unwrap();
    let path = db.path().join("live.db");
    let owner = Observations::sqlite(&path, point().history).await.unwrap();
    let mut conn = SqliteConnectOptions::new()
        .filename(path)
        .connect()
        .await
        .unwrap();
    sqlx::query("alter table observations rename to unexpected")
        .execute(&mut conn)
        .await
        .unwrap();
    refuses_incomplete_export(&owner).await;
}

#[tokio::test]
async fn postgres_refuses_to_export_without_the_observations_table() {
    let db = test_support::postgres().await;
    let owner = Observations::postgres(&db.url, point().history)
        .await
        .unwrap();
    sqlx::query("alter table observations rename to unexpected")
        .execute(&db.pool)
        .await
        .unwrap();
    refuses_incomplete_export(&owner).await;
}

#[tokio::test]
async fn postgres_rejects_a_divergent_image_instead_of_reporting_no_archives() {
    let db = test_support::postgres().await;
    let owner = Observations::postgres(&db.url, point().history)
        .await
        .unwrap();
    sqlx::query("update observation_owner set timeline = $1")
        .bind(Uuid::from_u128(99))
        .execute(&db.pool)
        .await
        .unwrap();
    let directory = private_directory();
    let participant = participant(&owner, &directory);
    let grant = participant.grant(point(), OwnerAction::Capture);
    assert_eq!(
        participant.port.capture(&grant, point()).await,
        Err(SnapshotError::Diverged)
    );
}
