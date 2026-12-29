use chrono::{DateTime, Utc};
use prism3d_contracts::snapshots_v1::{Artifact, DatabaseFormat};
use prism3d_host_db::{Pool, query_pool};
use sea_query::{Order, Query};
use serde_json::{Value, json};
use test_support::HostDatabase;
use uuid::Uuid;

use super::fixture::{Fixture, id};
use super::{host_image, read, ready};

const ISSUER: &str = "https://identity.example";

#[tokio::test]
async fn workshop_images_keep_the_cutoff_schema_without_copying_live_cutoffs() {
    let fixture = Fixture::new().await;
    let pool = &fixture.db.pool;
    let digest = vec![0xa7; 32];
    let revoked_at = "2035-01-02T03:04:05.123456Z".parse().unwrap();
    assert_eq!(
        insert_cutoff(pool, digest.clone(), revoked_at)
            .await
            .unwrap(),
        1
    );

    let client = fixture.connect();
    let image = host_image(&ready(client.request().await.unwrap()));
    let bytes = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => {
            let file = tempfile::NamedTempFile::new().unwrap();
            tokio::fs::write(file.path(), &bytes).await.unwrap();
            let copy = rusqlite::Connection::open(file.path()).unwrap();
            let count: i64 = copy
                .query_row("select count(*) from hosted_link_cutoffs", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0);
            assert!(
                !bytes
                    .windows(digest.len())
                    .any(|window| window == digest.as_slice())
            );
        }
        DatabaseFormat::PostgresExport => {
            let text = std::str::from_utf8(&bytes).unwrap();
            assert!(text.lines().all(|line| {
                let (table, _): (String, Value) = serde_json::from_str(line).unwrap();
                table != "hosted_link_cutoffs"
            }));
        }
    }

    let cutoffs = Query::select()
        .columns(["identity_digest", "revoked_at"])
        .from("hosted_link_cutoffs")
        .take();
    let live: Vec<(Vec<u8>, DateTime<Utc>)> =
        query_pool!(pool, cutoffs, query_as_with, fetch_all).unwrap();
    assert_eq!(live, [(digest, revoked_at)]);
}

#[tokio::test]
async fn link_cutoffs_reject_digests_that_are_not_32_bytes() {
    let db = HostDatabase::start().await;
    let revoked_at = "2035-01-02T03:04:05.123456Z".parse().unwrap();
    for length in [31, 33] {
        let err = insert_cutoff(&db.pool, vec![0xa7; length], revoked_at)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error()
                .map(sqlx::error::DatabaseError::kind),
            Some(sqlx::error::ErrorKind::CheckViolation)
        );
    }
}

async fn insert_cutoff(
    pool: &Pool,
    digest: Vec<u8>,
    revoked_at: DateTime<Utc>,
) -> Result<u64, sqlx::Error> {
    let cutoff = Query::insert()
        .into_table("hosted_link_cutoffs")
        .columns(["identity_digest", "revoked_at"])
        .values_panic([digest.into(), revoked_at.into()])
        .take();
    Ok(query_pool!(pool, cutoff, query_with, execute)?.rows_affected())
}

#[tokio::test]
async fn workshop_images_keep_hosted_links_but_exclude_approval_outcomes() {
    let fixture = Fixture::new().await;
    fixture.set_profile_version(1).await;
    let pool = &fixture.db.pool;
    let link = Query::insert()
        .into_table("hosted_identity_links")
        .columns([
            "id",
            "registration_id",
            "issuer",
            "subject",
            "profile_id",
            "provider",
        ])
        .values_panic([
            id(11).into(),
            id(12).into(),
            ISSUER.into(),
            id(13).into(),
            id(42).into(),
            "github".into(),
        ])
        .take();
    query_pool!(pool, link, query_with, execute).unwrap();
    let expires_at: DateTime<Utc> = "2035-01-02T03:04:05.123456Z".parse().unwrap();
    let outcome = Query::insert()
        .into_table("hosted_approval_outcomes")
        .columns([
            "local_scope",
            "registration_id",
            "request_id",
            "state",
            "intent_digest",
            "result_id",
            "expires_at",
        ])
        .values_panic([
            id(14).into(),
            id(12).into(),
            id(15).into(),
            "completed".into(),
            vec![1_u8; 32].into(),
            id(16).into(),
            expires_at.into(),
        ])
        .values_panic([
            id(14).into(),
            id(12).into(),
            id(17).into(),
            "pending".into(),
            vec![2_u8; 32].into(),
            None::<Uuid>.into(),
            expires_at.into(),
        ])
        .take();
    query_pool!(pool, outcome, query_with, execute).unwrap();

    let client = fixture.connect();
    let image = host_image(&ready(client.request().await.unwrap()));
    let bytes = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => assert_sqlite_image(&bytes).await,
        DatabaseFormat::PostgresExport => assert_postgres_image(&bytes),
    }

    let live_outcomes = Query::select()
        .columns(["state", "result_id"])
        .from("hosted_approval_outcomes")
        .order_by("request_id", Order::Asc)
        .take();
    let live: Vec<(String, Option<Uuid>)> =
        query_pool!(pool, live_outcomes, query_as_with, fetch_all).unwrap();
    assert_eq!(
        live,
        [
            ("completed".to_owned(), Some(id(16))),
            ("pending".to_owned(), None)
        ]
    );
}

async fn assert_sqlite_image(bytes: &[u8]) {
    let file = tempfile::NamedTempFile::new().unwrap();
    tokio::fs::write(file.path(), bytes).await.unwrap();
    let copy = rusqlite::Connection::open(file.path()).unwrap();
    let outcomes: i64 = copy
        .query_row("select count(*) from hosted_approval_outcomes", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(outcomes, 0);
    let link = copy
        .query_one(
            "select id, registration_id, issuer, subject, profile_id, provider from hosted_identity_links",
            [],
            |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        link,
        (
            id(11).into_bytes().to_vec(),
            id(12).into_bytes().to_vec(),
            ISSUER.to_owned(),
            id(13).into_bytes().to_vec(),
            id(42).into_bytes().to_vec(),
            "github".to_owned()
        )
    );
}

fn assert_postgres_image(bytes: &[u8]) {
    let text = std::str::from_utf8(bytes).unwrap();
    let rows: Vec<(String, Value)> = text
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(
        !rows
            .iter()
            .any(|(table, _)| table == "hosted_approval_outcomes")
    );
    let links: Vec<_> = rows
        .iter()
        .filter(|(table, _)| table == "hosted_identity_links")
        .map(|(_, row)| row)
        .collect();
    assert_eq!(
        links,
        [
            &json!({ "id": id(11), "registration_id": id(12), "issuer": ISSUER,
                  "subject": id(13), "profile_id": id(42), "provider": "github" })
        ]
    );
}
