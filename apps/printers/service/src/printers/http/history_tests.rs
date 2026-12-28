//! Exercise the history handler after admission of a User with no printer grants.

use std::sync::{Arc, atomic::Ordering};

use axum::{Extension, Router, http::StatusCode};
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

use crate::{
    Equipment, Runtime,
    database::query_pool,
    permissions::Access,
    startup_tests::{IdentityFixture, listener, test_runtime},
    test_database::Database,
};

struct Fixture {
    id: Uuid,
    identity: Arc<IdentityFixture>,
    url: String,
    runtime: Runtime,
    server: tokio::task::JoinHandle<()>,
    peer: tokio::task::JoinHandle<()>,
    _database: Database,
}

impl Fixture {
    async fn new() -> Self {
        let database = Database::new().await;
        // Keep the old session registered while an edit wins in the database.
        let (address, peer) =
            listener(Router::new().fallback(std::future::pending::<StatusCode>)).await;
        let id = Uuid::new_v4();
        let insert = Query::insert()
            .into_table("printers")
            .columns(["id", "name", "address"])
            .values_panic([id.into(), "Fixture".into(), address.into()])
            .take();
        query_pool!(&database.pool, insert, query_with, execute).unwrap();
        let identity = Arc::new(IdentityFixture::default());
        let catalog = tempfile::tempdir().unwrap();
        let equipment = Equipment::configured(catalog.path(), "off").unwrap();
        let runtime = test_runtime(&database.pool, identity.clone(), equipment).await;
        runtime.resume().await.unwrap();
        let admitted = Router::new()
            .route(
                "/api/printers/{id}/history",
                axum::routing::get(super::history),
            )
            .layer(Extension(Access::User {
                profile: Uuid::nil(),
                version: 0,
                printer_ids: Some(vec![]),
            }))
            .with_state(runtime.0.clone());
        let (base, server) = listener(admitted).await;
        Self {
            id,
            identity,
            url: format!("{base}/api/printers/{id}/history?series=bed&range=6h"),
            runtime,
            server,
            peer,
            _database: database,
        }
    }

    async fn status(&self) -> StatusCode {
        reqwest::get(&self.url).await.unwrap().status()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.runtime.sessions().stop(self.id);
        self.server.abort();
        self.peer.abort();
    }
}

#[tokio::test]
async fn losing_workshop_access_after_route_admission_withholds_history() {
    let fixture = Fixture::new().await;
    fixture.identity.denied.store(true, Ordering::SeqCst);
    assert_eq!(fixture.status().await, StatusCode::UNAUTHORIZED);
    fixture.identity.denied.store(false, Ordering::SeqCst);
    let response = reqwest::get(&fixture.url).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
}

#[tokio::test]
async fn a_session_still_polling_a_replaced_connection_cannot_serve_its_graph() {
    let fixture = Fixture::new().await;
    assert_eq!(fixture.status().await, StatusCode::OK);
    let rotate = Query::update()
        .table("printers")
        .value("connection_revision", Uuid::new_v4())
        .and_where(Expr::col("id").eq(fixture.id))
        .take();
    query_pool!(&fixture.runtime.0.pool, rotate, query_with, execute).unwrap();
    assert_eq!(fixture.status().await, StatusCode::NOT_FOUND);
    fixture.runtime.sessions().stop(fixture.id);
    fixture.runtime.resume().await.unwrap();
    assert_eq!(fixture.status().await, StatusCode::OK);
}
