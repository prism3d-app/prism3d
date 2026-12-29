use chrono::{DateTime, Utc};
use prism3d_contracts::snapshots_v1::{
    DatabaseFormat, ExternalRequirement, History, OwnerAction, SchemaVersion, SnapshotKey,
};
use project_service::{Database, Pool};
use serde::Deserialize;
use serde_json::Value;
use sqlx::{FromRow, error::ErrorKind, types::Json};
use uuid::Uuid;

use super::{
    OwnerDatabase, database_at_version, design, design_details, location, migration_history,
    project,
};

#[tokio::test]
async fn the_notes_upgrade_keeps_library_organization_and_private_design_notes() {
    let db = database_at_version(9).await;
    let location = location(&db.pool).await;
    let project = project(&db.pool, location).await;
    owner_sql!(
        &db.pool,
        sqlx::query("insert into project_starters (project_id) values ($1)").bind(project),
        execute
    )
    .unwrap();
    owner_sql!(
        &db.pool,
        sqlx::query(
            "update projects set stage = 'testing', priority = 'high', status = 'set_aside',
                organization_updated_at = '2027-01-01T09:00:00.000001Z' where id = $1",
        )
        .bind(project),
        execute
    )
    .unwrap();
    let profile = Uuid::from_u128(1);
    let (design, _) = design(&db.pool, profile, Some(project)).await;
    let before = migration_history(&db.pool).await;

    let pool = Pool::connect(&db.database).await.unwrap();

    let history = migration_history(&pool).await;
    let (prior, new) = history.split_at(before.len());
    assert_eq!(prior, before);
    assert_eq!(
        new.iter().map(|row| (row.0, row.1)).collect::<Vec<_>>(),
        [(10, true), (11, true)]
    );
    let saved: (Uuid, String, String, String, String, DateTime<Utc>) = owner_sql!(
        &pool,
        sqlx::query_as(
            "select l.location_id, l.title, p.stage, p.priority, p.status, p.organization_updated_at
             from project_library l join projects p on p.id = l.id where l.id = $1",
        )
        .bind(project),
        fetch_one
    )
    .unwrap();
    assert_eq!(
        saved,
        (
            location,
            "Bracket".into(),
            "testing".into(),
            "high".into(),
            "set_aside".into(),
            "2027-01-01T09:00:00.000001Z"
                .parse::<DateTime<Utc>>()
                .unwrap(),
        )
    );
    let private: (Uuid, Json<Value>) = owner_sql!(
        &pool,
        sqlx::query_as(
            "select project_id, details from project_designs where profile_id = $1 and id = $2",
        )
        .bind(profile)
        .bind(design),
        fetch_one
    )
    .unwrap();
    assert_eq!(private, (project, Json(design_details())));
    assert_eq!(notes(&pool).await, []);
}

#[tokio::test]
async fn notes_reject_an_unknown_visibility_or_missing_project() {
    let db = OwnerDatabase::migrated().await;
    let project = project(&db.pool, location(&db.pool).await).await;
    let missing = insert_note(&db.pool, Uuid::from_u128(99))
        .await
        .unwrap_err();
    assert_eq!(
        missing.as_database_error().unwrap().kind(),
        ErrorKind::ForeignKeyViolation
    );
    let note = insert_note(&db.pool, project).await.unwrap();
    assert_eq!(note.visibility, "personal");

    let invalid = owner_sql!(
        &db.pool,
        sqlx::query("update project_notes set visibility = $1 where id = $2")
            .bind("public")
            .bind(note.id),
        execute
    )
    .unwrap_err();
    assert_eq!(
        invalid.as_database_error().unwrap().kind(),
        ErrorKind::CheckViolation
    );
    let workspace: Note = owner_sql!(
        &db.pool,
        sqlx::query_as(
            "update project_notes set visibility = 'workspace' where id = $1 returning *"
        )
        .bind(note.id),
        fetch_one
    )
    .unwrap();
    assert_eq!(
        workspace,
        Note {
            visibility: "workspace".into(),
            ..note
        }
    );
}

#[tokio::test]
async fn the_owner_backup_retains_a_personal_note_after_live_project_deletion() {
    let db = OwnerDatabase::migrated().await;
    let location = location(&db.pool).await;
    let project = project(&db.pool, location).await;
    let note = insert_note(&db.pool, project).await.unwrap();
    assert_eq!(
        note,
        Note {
            id: Uuid::from_u128(2),
            project_id: project,
            author_profile_id: Uuid::from_u128(3),
            text: "Check screw clearance".into(),
            visibility: "personal".into(),
            created_at: "2027-01-01T09:00:00.000003Z".parse().unwrap(),
        }
    );
    let mut staging = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        staging.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let staging = staging.tempdir().unwrap();
    let owner = db.pool.snapshot(
        prism3d_snapshots::Config {
            namespace: project_service::PROJECTS_OWNER.into(),
            directory: staging.path().canonicalize().unwrap(),
            requirements: vec![ExternalRequirement::Data(location.into())],
        },
        None,
    );
    let key = SnapshotKey {
        history: History {
            installation: Uuid::from_u128(4).into(),
            timeline: Uuid::from_u128(5).into(),
        },
        id: Uuid::from_u128(6).into(),
    };
    let grant = owner.grant(key, OwnerAction::Capture);
    let captured = owner.port.capture(&grant, key).await.unwrap();
    assert_eq!(captured.image.image.schema_version, SchemaVersion(11));

    let deleted = owner_sql!(
        &db.pool,
        sqlx::query("delete from projects where id = $1").bind(project),
        execute
    )
    .unwrap();
    assert_eq!(deleted, 1);
    assert_eq!(notes(&db.pool).await, []);

    let grant = owner.grant(key, OwnerAction::Open(captured.image));
    let mut reader = owner
        .port
        .open_image(&grant, key, captured.image)
        .await
        .unwrap();
    let mut data = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let n = reader.read(&mut buffer).await.unwrap();
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..n]);
    }
    let saved = match captured.image.image.format {
        DatabaseFormat::PostgresExport => exported_notes(&data),
        DatabaseFormat::SqliteOnlineBackup => recovered_notes(&data).await,
    };
    assert_eq!(saved, [note]);
}

#[derive(Debug, Deserialize, FromRow, PartialEq)]
struct Note {
    id: Uuid,
    project_id: Uuid,
    author_profile_id: Uuid,
    text: String,
    visibility: String,
    created_at: DateTime<Utc>,
}

async fn insert_note(pool: &Pool, project: Uuid) -> Result<Note, sqlx::Error> {
    owner_sql!(
        pool,
        sqlx::query_as(
            "insert into project_notes (id, project_id, author_profile_id, text, created_at)
             values ($1, $2, $3, $4, '2027-01-01T09:00:00.000003Z') returning *",
        )
        .bind(Uuid::from_u128(2))
        .bind(project)
        .bind(Uuid::from_u128(3))
        .bind("Check screw clearance"),
        fetch_one
    )
}

async fn notes(pool: &Pool) -> Vec<Note> {
    owner_sql!(
        pool,
        sqlx::query_as("select * from project_notes"),
        fetch_all
    )
    .unwrap()
}

fn exported_notes(data: &[u8]) -> Vec<Note> {
    std::str::from_utf8(data)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<(String, Value)>(line).unwrap())
        .filter(|(table, _)| table == "project_notes")
        .map(|(_, row)| serde_json::from_value(row).unwrap())
        .collect()
}

async fn recovered_notes(data: &[u8]) -> Vec<Note> {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("projects.sqlite3");
    tokio::fs::write(&path, data).await.unwrap();
    let pool = Pool::connect(&Database::Sqlite(path)).await.unwrap();
    let recovered = notes(&pool).await;
    pool.sqlite().unwrap().close().await;
    recovered
}
