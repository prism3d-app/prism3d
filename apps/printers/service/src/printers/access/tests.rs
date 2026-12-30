use std::sync::{Arc, atomic::Ordering};

use axum::http::header;
use futures::StreamExt;

use super::*;
use crate::Equipment;
use crate::startup_tests::{IdentityFixture, test_runtime};
use crate::test_database::Database;

#[tokio::test]
async fn media_checks_after_preparing_metadata_and_after_waiting_for_storage() {
    let db = Database::new().await;
    let identity = Arc::new(IdentityFixture::default());
    identity.admin.store(true, Ordering::SeqCst);
    let catalog = tempfile::tempdir().unwrap();
    let equipment = Equipment::configured(catalog.path(), "off").unwrap();
    let runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
    let headers = HeaderMap::new();
    let actor = runtime.0.current(&headers).await.unwrap().unwrap();

    // Admission succeeded, but the grant changed while reading the metadata.
    identity.admin.store(false, Ordering::SeqCst);
    let metadata = Response::builder()
        .header(header::CONTENT_LENGTH, 3)
        .body(Body::empty())
        .unwrap();
    let head = saved_media(
        runtime.0.clone(),
        headers.clone(),
        actor.clone(),
        true,
        metadata,
    )
    .await;
    assert!(matches!(
        head,
        Err(ApiError::Status(StatusCode::UNAUTHORIZED))
    ));

    // A check only before polling the reader would miss this revocation.
    identity.admin.store(true, Ordering::SeqCst);
    let bytes = stream::once(async move {
        identity.denied.store(true, Ordering::SeqCst);
        Ok::<_, std::convert::Infallible>(b"mp4".as_slice())
    });
    let response = Response::new(Body::from_stream(bytes));
    let allowed = saved_media(runtime.0, headers, actor, false, response)
        .await
        .unwrap();
    let mut body = allowed.into_body().into_data_stream();
    assert!(matches!(body.next().await, Some(Err(_))));
    assert!(body.next().await.is_none());
}
