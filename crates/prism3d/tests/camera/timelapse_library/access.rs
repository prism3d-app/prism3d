//! Drive the release response body directly so TCP buffering cannot get
//! ahead of a browser revocation between polls.

use axum::{body::Body, http::Request, response::Response};
use tower::ServiceExt;

use super::*;

async fn playback(app: &App, id: Uuid, cookie: &str, range: Option<&str>) -> Response {
    let path = format!(
        "/api/printers/timelapses/{id}/video?download={}",
        range.is_some()
    );
    let mut request = Request::get(path).header("cookie", cookie);
    if let Some(range) = range {
        request = request.header("range", range);
    }
    let response = app
        .router()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), if range.is_some() { 206 } else { 200 });
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    response
}

async fn viewer(db: &common::Database) -> (Uuid, String) {
    let profile = common::add_profile(&db.host_pool, "Clip viewer").await;
    sqlx::query("update profiles set workshop_role = 'admin' where id = $1")
        .bind(profile)
        .execute(&db.host_pool)
        .await
        .unwrap();
    let cookie = common::profile_cookie(&db.host_pool, common::test_provider().id, profile).await;
    (profile, cookie)
}

#[tokio::test]
async fn revocation_before_the_first_poll_withholds_even_a_buffered_seek() {
    let db = common::database().await;
    let (app, printer) = bambu_printer(&db, "bambu-h3c", 9).await;
    let id = clip(&db, printer, "ready").await;
    let (profile, cookie) = viewer(&db).await;
    let response = playback(&app, id, &cookie, Some("bytes=2-4")).await;
    assert_eq!(response.headers()["content-range"], "bytes 2-4/10");
    let ended = sqlx::query("update browser_sessions set revoked_at=now() where profile_id=$1")
        .bind(profile)
        .execute(&db.host_pool)
        .await
        .unwrap();
    assert_eq!(ended.rows_affected(), 1);
    let mut body = response.into_body().into_data_stream();
    assert!(matches!(body.next().await, Some(Err(_))));
    assert!(body.next().await.is_none());

    let url = format!("{}/{id}/video", endpoint(&app));
    send(common::client().head(&url).header("cookie", &cookie), 401).await;
    let fresh = common::profile_cookie(&db.host_pool, common::test_provider().id, profile).await;
    let retry = playback(&app, id, &fresh, Some("bytes=2-4")).await;
    assert_eq!(
        axum::body::to_bytes(retry.into_body(), 3)
            .await
            .unwrap()
            .as_ref(),
        b"234"
    );
}

#[tokio::test]
async fn revoked_playback_and_unverifiable_downloads_fail_instead_of_finishing_short() {
    let db = common::database().await;
    let (app, printer) = bambu_printer(&db, "bambu-h3c", 9).await;
    let id = clip(&db, printer, "ready").await;
    let bytes = vec![42; 1024 * 1024 + 12];
    replace_video(&db, id, &bytes).await;
    for range in [None, Some("bytes=8-")] {
        let (profile, cookie) = viewer(&db).await;
        let response = playback(&app, id, &cookie, range).await;
        let mut body = response.into_body().into_data_stream();
        let first = body.next().await.unwrap().unwrap();
        assert_eq!(first.len(), 512 * 1024);
        assert!(first.iter().all(|byte| *byte == 42));
        if range.is_some() {
            sqlx::query("alter table browser_sessions rename to unavailable")
                .execute(&db.host_pool)
                .await
                .unwrap();
        } else {
            sqlx::query("update profiles set workshop_role='user', access_version=access_version+1 where id=$1")
                .bind(profile)
                .execute(&db.host_pool)
                .await
                .unwrap();
        }
        assert!(matches!(body.next().await, Some(Err(_))));
        if range.is_some() {
            sqlx::query("alter table unavailable rename to browser_sessions")
                .execute(&db.host_pool)
                .await
                .unwrap();
        }
        assert!(body.next().await.is_none());
    }
    let retry = send(
        common::client().get(format!("{}/{id}/video", endpoint(&app))),
        200,
    )
    .await;
    assert!(retry.bytes().await.unwrap().as_ref() == bytes.as_slice());
}
