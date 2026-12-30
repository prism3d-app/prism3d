//! Stop the fake source, change access, then release the next frame. Nothing
//! can have been buffered by the browser before the change.

use super::*;
use axum::{Router, body::Body, response::Response, routing::get};
use tokio::sync::Semaphore;

const WAIT: Duration = Duration::from_secs(5);

#[tokio::test]
async fn ending_one_browser_withholds_the_next_fragment_without_stopping_other_viewers() {
    let db = common::database().await;
    // The second timestamp completes the first fragment.
    let permits = Arc::new(Semaphore::new(2));
    let (address, camera) = camera_sending(Order::Stepped(permits.clone())).await;
    let (admin, id) = workshop(&db, &format!("rtsp://{SIGN_IN}@{address}/stream")).await;
    let user = common::as_user(&admin).await;
    let mut original = watch(&user, id).await;
    let mut other = watch(&admin, id).await;
    for viewer in [&mut original, &mut other] {
        assert!(matches!(next(viewer).await, Message::Text(_)));
        assert_eq!(first_box(&next(viewer).await), "ftyp");
        assert_eq!(first_box(&next(viewer).await), "moof");
    }
    let revoked = sqlx::query(
        "update browser_sessions set revoked_at=now()
         where profile_id in (select id from profiles where workshop_role='user')",
    )
    .execute(&db.host_pool)
    .await
    .unwrap();
    assert_eq!(revoked.rows_affected(), 1);
    permits.add_permits(1);
    within(WAIT, closed(original, false)).await;
    assert_eq!(first_box(&next(&mut other).await), "moof");
    assert_eq!(camera.taken.load(Ordering::SeqCst), 1);

    assert_eq!(
        edit(&admin, id, json!({"forget_camera":true}))
            .await
            .status(),
        204
    );
    permits.add_permits(1);
    within(WAIT, closed(other, false)).await;
}

async fn jpeg_camera(mut pictures: tokio::sync::watch::Receiver<()>) -> String {
    // Every connection starts with one picture, whether the previous viewer
    // left the upstream feed lingering or it has already been released.
    pictures.mark_changed();
    let route = get(move || async move {
        let frames = futures::stream::unfold(pictures, |mut pictures| async move {
            pictures.changed().await.ok()?;
            Some((
                Ok::<_, std::convert::Infallible>(b"\xff\xd8picture\xff\xd9".as_slice()),
                pictures,
            ))
        });
        Response::builder()
            .header("content-type", "multipart/x-mixed-replace; boundary=cam")
            .body(Body::from_stream(frames))
            .unwrap()
    });
    common::serve_fake(Router::new().route("/stream", route)).await
}

#[tokio::test]
async fn mjpeg_withholds_the_next_picture_when_the_host_cannot_verify_the_viewer() {
    let db = common::database().await;
    let (camera, pictures) = tokio::sync::watch::channel(());
    let address = jpeg_camera(pictures).await;
    let (admin, id) = workshop(&db, &format!("http://{address}/stream")).await;
    let url = format!("{}/api/printers/{id}/camera/mjpeg", admin.url);
    let mut video = within(WAIT, reqwest::get(&url)).await.unwrap();
    assert_eq!(video.status(), 200);
    let mut first = Vec::new();
    while !first.ends_with(b"\xff\xd9\r\n") {
        first.extend_from_slice(&within(WAIT, video.chunk()).await.unwrap().unwrap());
    }
    assert!(first.ends_with(b"\xff\xd8picture\xff\xd9\r\n"));
    sqlx::query("alter table browser_sessions rename to unavailable")
        .execute(&db.host_pool)
        .await
        .unwrap();
    camera.send(()).unwrap();
    assert_eq!(within(WAIT, video.chunk()).await.unwrap(), None);
    sqlx::query("alter table unavailable rename to browser_sessions")
        .execute(&db.host_pool)
        .await
        .unwrap();
    let mut fresh = within(WAIT, reqwest::get(&url)).await.unwrap();
    assert_eq!(fresh.status(), 200);
    assert!(within(WAIT, fresh.chunk()).await.unwrap().is_some());
}
