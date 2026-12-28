use std::collections::BTreeMap;

use prism3d_contracts::snapshots_v1::{History, OwnerAction, SchemaVersion, SnapshotKey};
use project_service::{Config, Pool, StartError, start_database};
use serde_json::{Value, json};
use sqlx::{SqlitePool, types::Json};
use tokio::net::TcpListener;
use uuid::Uuid;

use super::{BIND, OwnerDatabase, migration_history, table_exists};

async fn database_at_version(version: i64) -> OwnerDatabase {
    let mut db = OwnerDatabase::fresh().await;
    if let Some(pool) = db.pool.sqlite() {
        // The unmigrated fixture pool does not know the owner's collation.
        let options = (*pool.connect_options())
            .clone()
            .collation("projects_fold", |a, b| {
                a.to_lowercase().cmp(&b.to_lowercase())
            });
        db.pool = SqlitePool::connect_with(options).await.unwrap().into();
    }
    match &db.pool {
        Pool::Postgres(pool) => sqlx::migrate!("./migrations/postgres")
            .run_to(version, pool)
            .await
            .unwrap(),
        Pool::Sqlite(_) => sqlx::migrate!("./migrations/sqlite")
            .run_to(version, db.pool.sqlite().unwrap())
            .await
            .unwrap(),
    }
    db
}

#[tokio::test]
async fn a_populated_legacy_library_is_refused_before_binding_and_an_empty_retry_succeeds() {
    let db = database_at_version(3).await;
    let location = location(&db.pool).await;
    let project = project(&db.pool, location).await;
    let member = Uuid::new_v4();
    owner_sql!(
        &db.pool,
        sqlx::query(
            "insert into project_members (project_id, profile_id, access) values ($1, $2, 'read')"
        )
        .bind(project)
        .bind(member),
        execute
    )
    .unwrap();
    let before = migration_history(&db.pool).await;
    let taken = TcpListener::bind(BIND).await.unwrap();
    let error = start_database(&db.database, taken.local_addr().unwrap(), Config::default())
        .await
        .err()
        .expect("an existing project must prevent activation");
    assert!(
        matches!(error, StartError::LegacyLibraryNotEmpty(_)),
        "{error}"
    );
    assert_eq!(migration_history(&db.pool).await, before);
    assert!(!table_exists(&db.pool, "project_shared_library_guard").await);
    let retained: (Uuid, String, Uuid, String) = owner_sql!(
        &db.pool,
        sqlx::query_as(
            "select p.id, p.title, m.profile_id, m.access from projects p
             join project_members m on m.project_id = p.id",
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(retained, (project, "Bracket".into(), member, "read".into()));

    // Remove only the test data to exercise in-place retry of the failed
    // migration. Real populated Libraries have no alpha carryover path.
    owner_sql!(
        &db.pool,
        sqlx::query("delete from project_members where project_id = $1").bind(project),
        execute
    )
    .unwrap();
    // Even a project with no membership or Library receipt blocks activation.
    let error = start_database(&db.database, taken.local_addr().unwrap(), Config::default())
        .await
        .err()
        .expect("any legacy project row must prevent activation");
    assert!(
        matches!(error, StartError::LegacyLibraryNotEmpty(_)),
        "{error}"
    );
    owner_sql!(
        &db.pool,
        sqlx::query("delete from projects where id = $1").bind(project),
        execute
    )
    .unwrap();
    start(&db).await;
    let after = migration_history(&db.pool).await;
    let (legacy, applied) = after.split_at(before.len());
    assert_eq!(legacy, before);
    let applied: Vec<_> = applied.iter().map(|row| (row.0, row.1)).collect();
    assert_eq!(
        applied,
        [
            (4, true),
            (5, true),
            (6, true),
            (7, true),
            (8, true),
            (9, true)
        ]
    );
    assert!(!table_exists(&db.pool, "project_members").await);
}

#[tokio::test]
async fn an_empty_legacy_library_preserves_private_designs_without_copying_them_to_library() {
    let db = database_at_version(3).await;
    let owner = Uuid::new_v4();
    let (design, request) = design(&db.pool, owner, None).await;
    start(&db).await;

    let saved: (Uuid, Uuid, Uuid, Json<Value>, bool) = owner_sql!(
        &db.pool,
        sqlx::query_as(
            "select d.profile_id, d.id, r.request_id, d.details, d.available
             from project_design_list d
             join project_design_receipts r on r.profile_id = d.profile_id and r.id = d.id",
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(
        saved,
        (owner, design, request, Json(design_details()), true)
    );
    let project_count: i64 = owner_sql!(
        &db.pool,
        sqlx::query_scalar("select count(*) from projects"),
        fetch_one
    )
    .unwrap();
    assert_eq!(project_count, 0);
}

#[tokio::test]
async fn snapshot_export_describes_the_cutover_schema_without_project_members() {
    let db = OwnerDatabase::migrated().await;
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
            requirements: vec![],
        },
        None,
    );
    let key = SnapshotKey {
        history: History {
            installation: Uuid::new_v4().into(),
            timeline: Uuid::new_v4().into(),
        },
        id: Uuid::new_v4().into(),
    };
    let grant = owner.grant(key, OwnerAction::Capture);
    let captured = owner.port.capture(&grant, key).await.unwrap();
    assert_eq!(captured.image.image.schema_version, SchemaVersion(9));
}

#[tokio::test]
async fn the_starter_upgrade_preserves_a_project_its_receipt_and_its_file_lock() {
    let db = database_at_version(5).await;
    let location = location(&db.pool).await;
    let project = project(&db.pool, location).await;
    let profile = Uuid::new_v4();
    let revision = revision(&db.pool, project, profile).await;
    let receipt = Uuid::new_v4();
    owner_sql!(
        &db.pool,
        sqlx::query(
            "insert into project_imports (profile_id, import_id, revision_id) values ($1, $2, $3)"
        )
        .bind(profile)
        .bind(receipt)
        .bind(revision),
        execute
    )
    .unwrap();
    let session = Uuid::new_v4();
    let file: Uuid = owner_sql!(
        &db.pool,
        sqlx::query_scalar(
            "insert into project_file_locks (file_id, session_id, profile_id, expires_at)
             select file_id, $1, $2, $3 from project_file_revisions where id = $4 returning file_id",
        )
        .bind(session)
        .bind(profile)
        .bind(chrono::Utc::now() + chrono::TimeDelta::minutes(5))
        .bind(revision),
        fetch_one
    )
    .unwrap();
    let before = migration_history(&db.pool).await;
    start(&db).await;
    let after = migration_history(&db.pool).await;
    let (prior, added) = after.split_at(before.len());
    assert_eq!(prior, before);
    assert_eq!(
        added.iter().map(|row| (row.0, row.1)).collect::<Vec<_>>(),
        [(6, true), (7, true), (8, true), (9, true)]
    );
    let rows: Vec<(Uuid, Uuid, Uuid, Uuid, bool)> = owner_sql!(
        &db.pool,
        sqlx::query_as(
            "select id, revision_id, importing_profile_id, import_id, can_move from project_library",
        ),
        fetch_all
    )
    .unwrap();
    assert_eq!(rows, [(project, revision, profile, receipt, true)]);
    let locks: Vec<(Uuid, Uuid, Uuid)> = owner_sql!(
        &db.pool,
        sqlx::query_as("select file_id, session_id, profile_id from project_file_locks"),
        fetch_all
    )
    .unwrap();
    assert_eq!(locks, [(file, session, profile)]);
}

#[tokio::test]
async fn upgrading_a_shared_library_adds_organization_without_rewriting_prior_migrations() {
    let db = database_at_version(7).await;
    let location = location(&db.pool).await;
    let project = project(&db.pool, location).await;
    let profile = Uuid::new_v4();
    let saved = revision(&db.pool, project, profile).await;
    owner_sql!(
        &db.pool,
        sqlx::query(
            "insert into project_imports (profile_id, import_id, revision_id) values ($1, $2, $3)"
        )
        .bind(profile)
        .bind(Uuid::new_v4())
        .bind(saved),
        execute
    )
    .unwrap();
    let (job, plate) = (Uuid::new_v4(), Uuid::new_v4());
    owner_sql!(
        &db.pool,
        sqlx::query(
            "update project_file_revisions set slice_job_id = $1, slice_plate_id = $2 where id = $3"
        )
        .bind(job)
        .bind(plate)
        .bind(saved),
        execute
    )
    .unwrap();
    let before = migration_history(&db.pool).await;

    start(&db).await;

    let after = migration_history(&db.pool).await;
    let (prior, added) = after.split_at(before.len());
    assert_eq!(prior, before);
    assert_eq!(
        added.iter().map(|row| (row.0, row.1)).collect::<Vec<_>>(),
        [(8, true), (9, true)]
    );
    let row: (Uuid, String, Option<String>, String, String, bool) = owner_sql!(
        &db.pool,
        sqlx::query_as(
            "select library.id, library.title, p.stage, p.priority, p.status,
                    p.organization_updated_at is null
             from project_library library join projects p on p.id = library.id",
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(
        row,
        (
            project,
            "Bracket".into(),
            None,
            "normal".into(),
            "active".into(),
            true
        )
    );
    let binding: (Option<Uuid>, Option<Uuid>) = owner_sql!(
        &db.pool,
        sqlx::query_as(
            "select slice_job_id, slice_plate_id from project_file_revisions where id = $1"
        )
        .bind(saved),
        fetch_one
    )
    .unwrap();
    assert_eq!(binding, (Some(job), Some(plate)));
}

#[tokio::test]
async fn a_design_link_is_available_for_an_existing_project_but_not_another_projects_revision() {
    let db = OwnerDatabase::migrated().await;
    let pool = &db.pool;
    let location = location(pool).await;
    let target = project(pool, location).await;
    let other = project(pool, location).await;
    let owner = Uuid::new_v4();
    let (bookmark, _) = design(pool, owner, Some(target)).await;
    let (missing, _) = design(pool, Uuid::new_v4(), Some(Uuid::new_v4())).await;
    let (wrong_revision, _) = design(pool, Uuid::new_v4(), Some(target)).await;
    let revision = revision(pool, other, owner).await;
    owner_sql!(
        pool,
        sqlx::query("update project_designs set revision_id = $1 where id = $2")
            .bind(revision)
            .bind(wrong_revision),
        execute
    )
    .unwrap();
    let saved: Vec<(Uuid, bool)> = owner_sql!(
        pool,
        sqlx::query_as("select id, available from project_design_list"),
        fetch_all
    )
    .unwrap();
    assert_eq!(
        saved.into_iter().collect::<BTreeMap<_, _>>(),
        BTreeMap::from([(bookmark, true), (missing, false), (wrong_revision, false)])
    );
}

async fn start(db: &OwnerDatabase) {
    drop(
        start_database(&db.database, BIND.parse().unwrap(), Config::default())
            .await
            .unwrap(),
    );
}

async fn location(pool: &Pool) -> Uuid {
    let id = Uuid::new_v4();
    owner_sql!(
        pool,
        sqlx::query(
            "insert into project_storage_locations (id, kind, name) values ($1, 'deployment', 'Fixture Library')",
        )
        .bind(id),
        execute
    )
    .unwrap();
    id
}

async fn project(pool: &Pool, location: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    owner_sql!(
        pool,
        sqlx::query("insert into projects (id, location_id, title) values ($1, $2, 'Bracket')")
            .bind(id)
            .bind(location),
        execute
    )
    .unwrap();
    id
}

async fn revision(pool: &Pool, project: Uuid, saved_by: Uuid) -> Uuid {
    let file = Uuid::new_v4();
    let revision = Uuid::new_v4();
    owner_sql!(
        pool,
        sqlx::query(
            "insert into project_files (id, project_id, file_name, kind) values ($1, $2, 'bracket.step', 'source')",
        )
        .bind(file)
        .bind(project),
        execute
    )
    .unwrap();
    owner_sql!(
        pool,
        sqlx::query(
            "insert into project_file_revisions (id, file_id, saved_by, origin, original)
             values ($1, $2, $3, 'own_design', $4)",
        )
        .bind(revision)
        .bind(file)
        .bind(saved_by)
        .bind(Json(
            json!({"file_name": "bracket.step", "size": 9, "sha256": "0".repeat(64)})
        )),
        execute
    )
    .unwrap();
    revision
}

fn design_details() -> Value {
    json!({"title": "Pocket hook", "notes": "Personal experiment", "priority": "low", "stage": "idea"})
}

async fn design(pool: &Pool, owner: Uuid, project: Option<Uuid>) -> (Uuid, Uuid) {
    let (design, request) = (Uuid::new_v4(), Uuid::new_v4());
    owner_sql!(
        pool,
        sqlx::query("insert into project_design_queues (profile_id) values ($1)").bind(owner),
        execute
    )
    .unwrap();
    owner_sql!(
        pool,
        sqlx::query(
            "insert into project_design_receipts (profile_id, id, request_id, fingerprint) values ($1, $2, $3, $4)",
        )
        .bind(owner)
        .bind(design)
        .bind(request)
        .bind(&[8u8; 32][..]),
        execute
    )
    .unwrap();
    owner_sql!(
        pool,
        sqlx::query(
            "insert into project_designs (profile_id, id, position, details, project_id) values ($1, $2, 1, $3, $4)",
        )
        .bind(owner)
        .bind(design)
        .bind(Json(design_details()))
        .bind(project),
        execute
    )
    .unwrap();
    (design, request)
}
