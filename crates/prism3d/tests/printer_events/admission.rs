//! Check delivery between periodic grant checks, without a printer session or a sampler.

use std::time::Duration;

use serde_json::json;
use tokio::time::{Instant, timeout_at};
use uuid::Uuid;

use super::{FIRST, SECOND, Stream, anonymous, seed_finished_printers};

/// Bound the whole exchange from before open to EOF, ahead of the first ten-second grant check.
async fn before_first_grant_check(delivery: impl Future<Output = ()>) {
    let deadline = Instant::now() + Duration::from_secs(5);
    timeout_at(deadline, delivery)
        .await
        .expect("the sample must close the stream before the periodic grant check");
    // A ready future can win even if the runtime didn't poll it until after the deadline.
    assert!(
        Instant::now() < deadline,
        "delivery exceeded the test window"
    );
}

async fn workshop(db: &anonymous::Database) -> (anonymous::App, Stream) {
    seed_finished_printers(db).await;
    let provider = anonymous::test_provider();
    let cookie = anonymous::admin_cookie(&db.host_pool, provider.id).await;
    let options = anonymous::Options {
        providers: vec![provider],
        ..Default::default()
    };
    let app = anonymous::serve_with(db, options).await;
    let control = Stream::open_with_cookie(&app, Some(&cookie)).await;
    (app, control)
}

async fn observer(db: &anonymous::Database) -> (Uuid, String) {
    let profile = anonymous::add_profile(&db.host_pool, "Observer").await;
    let cookie =
        anonymous::profile_cookie(&db.host_pool, anonymous::test_provider().id, profile).await;
    (profile, cookie)
}

async fn announce(db: &anonymous::Database, id: Uuid) {
    crate::machines_sql!(
        &db.pool,
        sqlx::query("insert into printer_change_outbox (kind, printer_id) values ('sampled', $1)")
            .bind(id),
        execute
    )
    .unwrap();
}

async fn expect_sample(stream: &mut Stream, id: Uuid) {
    assert_eq!(
        stream.next_event().await,
        ("sampled".into(), json!({"ids": [id]}))
    );
}

async fn only_control_receives_next_sample(
    db: &anonymous::Database,
    control: &mut Stream,
    revoked: Stream,
) {
    announce(db, SECOND).await;
    let closed = revoked.until_closed(|data| panic!("sent after revocation: {data}"));
    tokio::join!(closed, expect_sample(control, SECOND));
}

#[tokio::test]
async fn signed_out_requests_cannot_read_the_fleet_or_open_a_stream() {
    let db = anonymous::database().await;
    seed_finished_printers(&db).await;
    let app = anonymous::serve(&db).await;
    for path in ["printers", "printers/events", "printer-models"] {
        let read = || anonymous::client().get(format!("{}/api/{path}", app.url));
        for request in [
            read(),
            read()
                .header("x-prism3d-profile", Uuid::new_v4().to_string())
                .header("x-prism3d-role", "admin"),
        ] {
            let denied = request.send().await.unwrap();
            assert_eq!(denied.status(), 401, "{path}");
            assert!(denied.bytes().await.unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn removing_the_users_sign_in_method_ends_delivery_and_blocks_reconnecting() {
    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    let (profile, cookie) = observer(&db).await;
    before_first_grant_check(async {
        let mut user = Stream::open_with_cookie(&app, Some(&cookie)).await;
        announce(&db, FIRST).await;
        expect_sample(&mut user, FIRST).await;
        expect_sample(&mut control, FIRST).await;

        sqlx::query("delete from profile_sign_ins where profile_id=$1")
            .bind(profile)
            .execute(&db.host_pool)
            .await
            .unwrap();
        only_control_receives_next_sample(&db, &mut control, user).await;
    })
    .await;
    let denied = anonymous::client()
        .get(format!("{}/api/printers/events", app.url))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 401);
}

async fn announce_card_and_sample(db: &anonymous::Database, control: &mut Stream) {
    crate::machines_sql!(
        &db.pool,
        sqlx::query(
            "insert into printer_change_outbox (kind, printer_id)
             values ('printer', $1), ('sampled', $1)"
        )
        .bind(FIRST),
        execute
    )
    .unwrap();
    control
        .next_where("printer", |card| card["id"] == json!(FIRST))
        .await;
    expect_sample(control, FIRST).await;
}

#[tokio::test]
async fn revocation_between_a_card_and_its_sample_in_one_batch_withholds_the_sample() {
    use axum::{body::Body, http::Request};
    use futures::StreamExt;
    use tower::ServiceExt;

    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    let (profile, cookie) = observer(&db).await;
    before_first_grant_check(async {
        // Poll the response directly so TCP cannot read ahead while we revoke access.
        let request = Request::get("/api/printers/events")
            .header("cookie", cookie)
            .body(Body::empty())
            .unwrap();
        let response = app.router().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200);
        let mut user = response.into_body().into_data_stream();
        assert_eq!(user.next().await.unwrap().unwrap(), ": open\n\n");

        announce_card_and_sample(&db, &mut control).await;
        let card = user.next().await.unwrap().unwrap();
        let payload = card.strip_prefix(b"event: printer\ndata: ").unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(payload).unwrap()["id"],
            json!(FIRST)
        );

        sqlx::query("update profiles set access_version=access_version+1 where id=$1")
            .bind(profile)
            .execute(&db.host_pool)
            .await
            .unwrap();
        let next = user.next().await;
        assert!(next.is_none(), "sent after revocation: {next:?}");
    })
    .await;
}

#[tokio::test]
async fn users_without_command_access_receive_samples_only_until_suspension() {
    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    let (profile, cookie) = observer(&db).await;
    sqlx::query("update profiles set printer_ids='{}' where id=$1")
        .bind(profile)
        .execute(&db.host_pool)
        .await
        .unwrap();
    before_first_grant_check(async {
        let mut user = Stream::open_with_cookie(&app, Some(&cookie)).await;
        announce(&db, FIRST).await;
        expect_sample(&mut user, FIRST).await;
        expect_sample(&mut control, FIRST).await;

        sqlx::query(
            "update profiles set suspended=true, access_version=access_version+1 where id=$1",
        )
        .bind(profile)
        .execute(&db.host_pool)
        .await
        .unwrap();
        only_control_receives_next_sample(&db, &mut control, user).await;
    })
    .await;
}

#[tokio::test]
async fn an_unreadable_profile_store_closes_all_streams_until_a_fresh_admission() {
    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    let (_, cookie) = observer(&db).await;
    before_first_grant_check(async {
        let mut user = Stream::open_with_cookie(&app, Some(&cookie)).await;
        announce(&db, FIRST).await;
        expect_sample(&mut user, FIRST).await;
        expect_sample(&mut control, FIRST).await;
        sqlx::query("alter table profiles rename to unavailable_profiles")
            .execute(&db.host_pool)
            .await
            .unwrap();
        announce(&db, SECOND).await;
        for stream in [user, control] {
            stream
                .until_closed(|data| panic!("sent during outage: {data}"))
                .await;
        }
    })
    .await;

    sqlx::query("alter table unavailable_profiles rename to profiles")
        .execute(&db.host_pool)
        .await
        .unwrap();
    let mut reopened = Stream::open_with_cookie(&app, Some(&cookie)).await;
    announce(&db, FIRST).await;
    expect_sample(&mut reopened, FIRST).await;
}
