use prism3d_contracts::snapshots_v1::{Artifact, DatabaseFormat};
use prism3d_host::HostPool;
use prism3d_host_db::query_pool;
use prism3d_identity::profiles;
use sea_query::Query;
use serde_json::Value;
use test_support::HostDatabase;

use super::{fixture::Fixture, host_image, read, ready};

#[tokio::test]
async fn an_initialized_image_without_profiles_still_refuses_first_setup() {
    let fixture = Fixture::new().await;
    fixture.set_profile_version(1).await;
    let remove = Query::delete().from_table("profiles").take();
    let removed = query_pool!(&fixture.db.pool, remove, query_with, execute).unwrap();
    assert_eq!(removed.rows_affected(), 1);

    let client = fixture.connect();
    let image = host_image(&ready(client.request().await.unwrap()));
    let bytes = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => {
            let copy = tempfile::NamedTempFile::new().unwrap();
            tokio::fs::write(copy.path(), bytes).await.unwrap();
            let restored = HostPool::connect_existing(None, copy.path()).await.unwrap();
            assert_eq!(profiles::setup_code(&restored).await.unwrap(), None);
        }
        DatabaseFormat::PostgresExport => {
            let rows: Vec<_> = std::str::from_utf8(&bytes)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<(String, Value)>(line).unwrap())
                .filter(|(table, _)| table == "workshop_initialization")
                .collect();
            assert_eq!(rows.len(), 1);
            // Restore the durable singleton into the matching empty schema,
            // without relying on an imported profile to set it again.
            let restored = HostDatabase::start_postgres().await;
            let pool = restored.pool.postgres().unwrap();
            sqlx::query("delete from workshop_initialization")
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("insert into workshop_initialization select * from json_populate_record(null::workshop_initialization, $1::json)")
                .bind(rows[0].1.to_string()).execute(pool).await.unwrap();
            assert_eq!(profiles::setup_code(&restored.pool).await.unwrap(), None);
        }
    }
}
