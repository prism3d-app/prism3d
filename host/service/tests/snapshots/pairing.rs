use axum::http::{HeaderMap, header};
use prism3d_contracts::snapshots_v1::{Artifact, DatabaseFormat};
use prism3d_host_db::query_pool;
use prism3d_identity::sign_in::pairing::{Pairing, Purpose, Requester, State};
use prism3d_identity::{Host, Product};
use sea_query::Query;

use super::{fixture::Fixture, host_image, read, ready};

#[tokio::test]
async fn capture_excludes_pairing_requests_and_limits_without_cancelling_live_requests() {
    let fixture = Fixture::new().await;
    fixture.set_profile_version(1).await;
    let host = Host {
        product: Product::Prism3D,
        pool: fixture.db.pool.clone(),
        grant_fences: Default::default(),
        session_key: [7; 32].into(),
        public_url: "https://workshop.invalid".into(),
        providers: Default::default(),
        hosted_approvals: None,
        http: reqwest::Client::new(),
        login_index: None,
        web_index: None,
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::ORIGIN, host.public_url.parse().unwrap());
    let pairing = Pairing::new(&host, &headers).unwrap();
    let requester = Requester::new([1; 32], [2; 32]);
    let started = pairing.start(&requester, Purpose::Session).await.unwrap();
    let counters = Query::select()
        .column("bucket")
        .from("browser_pairing_limits")
        .take();
    let before: Vec<Vec<u8>> =
        query_pool!(&host.pool, counters, query_scalar_with, fetch_all).unwrap();
    assert_eq!(before.len(), 2);

    let client = fixture.connect();
    let image = host_image(&ready(client.request().await.unwrap()));
    let bytes = read(client.open(Artifact::Image(image)).await.unwrap()).await;
    match image.image.format {
        DatabaseFormat::SqliteOnlineBackup => {
            let file = tempfile::NamedTempFile::new().unwrap();
            tokio::fs::write(file.path(), &bytes).await.unwrap();
            let copy = rusqlite::Connection::open(file.path()).unwrap();
            let rows: i64 = copy.query_row(
                "select (select count(*) from browser_pairings) + (select count(*) from browser_pairing_limits)",
                [],
                |row| row.get(0),
            ).unwrap();
            assert_eq!(rows, 0);
            assert!(
                !bytes
                    .windows(16)
                    .any(|window| window == started.id.as_bytes())
            );
            for bucket in &before {
                assert!(!bytes.windows(bucket.len()).any(|window| window == bucket));
            }
        }
        DatabaseFormat::PostgresExport => {
            for line in std::str::from_utf8(&bytes).unwrap().lines() {
                let (table, _): (String, serde_json::Value) = serde_json::from_str(line).unwrap();
                assert!(!matches!(
                    table.as_str(),
                    "browser_pairings" | "browser_pairing_limits"
                ));
            }
        }
    }
    let after: Vec<Vec<u8>> =
        query_pool!(&host.pool, counters, query_scalar_with, fetch_all).unwrap();
    assert_eq!(after.len(), before.len());
    assert!(before.iter().all(|bucket| after.contains(bucket)));
    assert_eq!(
        pairing
            .status(&requester, started.id, Purpose::Session)
            .await
            .unwrap(),
        State::Pending
    );
}
