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
async fn guests_receive_samples_only_while_the_workshop_is_open() {
    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    before_first_grant_check(async {
        let mut guest = Stream::open(&app).await;
        announce(&db, FIRST).await;
        expect_sample(&mut guest, FIRST).await;
        expect_sample(&mut control, FIRST).await;

        sqlx::query("update sign_in_policy set required=true")
            .execute(&db.host_pool)
            .await
            .unwrap();
        only_control_receives_next_sample(&db, &mut control, guest).await;
    })
    .await;
    let denied = reqwest::get(format!("{}/api/printers/events", app.url))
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
    before_first_grant_check(async {
        // Poll the response directly so TCP cannot read ahead while we revoke access.
        let request = Request::get("/api/printers/events")
            .body(Body::empty())
            .unwrap();
        let response = app.router().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200);
        let mut guest = response.into_body().into_data_stream();
        assert_eq!(guest.next().await.unwrap().unwrap(), ": open\n\n");

        announce_card_and_sample(&db, &mut control).await;
        let card = guest.next().await.unwrap().unwrap();
        let payload = card.strip_prefix(b"event: printer\ndata: ").unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(payload).unwrap()["id"],
            json!(FIRST)
        );

        sqlx::query("update sign_in_policy set required=true")
            .execute(&db.host_pool)
            .await
            .unwrap();
        let next = guest.next().await;
        assert!(next.is_none(), "sent after revocation: {next:?}");
    })
    .await;
}

#[tokio::test]
async fn members_without_command_access_receive_samples_but_a_revoked_stream_cannot_become_guest() {
    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    let profile = anonymous::add_profile(&db.host_pool, "Observer").await;
    sqlx::query("update profiles set printer_ids='{}' where id=$1")
        .bind(profile)
        .execute(&db.host_pool)
        .await
        .unwrap();
    let cookie =
        anonymous::profile_cookie(&db.host_pool, anonymous::test_provider().id, profile).await;
    before_first_grant_check(async {
        let mut member = Stream::open_with_cookie(&app, Some(&cookie)).await;
        announce(&db, FIRST).await;
        expect_sample(&mut member, FIRST).await;
        expect_sample(&mut control, FIRST).await;

        sqlx::query(
            "update profiles set suspended=true, access_version=access_version+1 where id=$1",
        )
        .bind(profile)
        .execute(&db.host_pool)
        .await
        .unwrap();
        only_control_receives_next_sample(&db, &mut control, member).await;
    })
    .await;
}

#[tokio::test]
async fn an_unreadable_guest_policy_closes_the_stream_until_a_fresh_admission() {
    let db = anonymous::database().await;
    let (app, mut control) = workshop(&db).await;
    before_first_grant_check(async {
        let guest = Stream::open(&app).await;
        sqlx::query("alter table sign_in_policy rename to unavailable_policy")
            .execute(&db.host_pool)
            .await
            .unwrap();
        only_control_receives_next_sample(&db, &mut control, guest).await;
    })
    .await;

    sqlx::query("alter table unavailable_policy rename to sign_in_policy")
        .execute(&db.host_pool)
        .await
        .unwrap();
    let mut reopened = Stream::open(&app).await;
    announce(&db, FIRST).await;
    expect_sample(&mut reopened, FIRST).await;
}
