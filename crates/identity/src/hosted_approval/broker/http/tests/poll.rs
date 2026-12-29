use super::*;
use crate::hosted_approval::broker::BrokerStoreError;

#[tokio::test]
async fn a_result_and_replay_receipt_survive_tls_restart_but_not_the_deadline() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1025).await;
    let _ = approve(&op, "google", &running, &fixture).await;
    let mut claims = op.poll_claims(&running, 2);
    let before = poll_jwt(&claims, &keys(2).0);
    let response = running.poll_jwt(&before).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/jwt");
    let original = response.bytes().await.unwrap();

    let running = fixture.restart(running).await;
    assert_eq!(
        running.poll_jwt(&before).await.status(),
        StatusCode::FORBIDDEN
    );
    claims["jti"] = json!(Uuid::new_v4());
    let retry = running.poll_jwt(&poll_jwt(&claims, &keys(2).0)).await;
    assert_eq!(retry.status(), StatusCode::OK);
    assert_eq!(retry.bytes().await.unwrap(), original);
    fixture.clock.store(1025, Ordering::Relaxed);
    claims["jti"] = json!(Uuid::new_v4());
    claims["iat"] = json!(1024);
    claims["exp"] = json!(1026);
    assert_eq!(
        running
            .poll_jwt(&poll_jwt(&claims, &keys(2).0))
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn polls_refuse_other_installations_unregistered_origins_and_invalid_assertions() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    let request = op.pending.request();
    let mismatched = running
        .broker
        .register(&workshop(2, CLUB_ORIGIN), request)
        .await;
    assert!(matches!(mismatched, Err(BrokerStoreError::Unavailable)));
    let same = running
        .broker
        .register(&workshop(2, HOME_ORIGIN), request)
        .await
        .unwrap();
    assert_eq!(same.url, op.link.url);
    assert_eq!(same.comparison_code, op.link.comparison_code);
    let home = op.poll_claims(&running, 2);
    let club = op.poll_claims(&running, 3);
    for (claims, signer) in [
        (club.clone(), 3),
        (home.clone(), 3),
        (op.poll_claims(&running, 9), 9),
    ] {
        assert_eq!(
            running
                .poll_jwt(&poll_jwt(&claims, &keys(signer).0))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    for (field, value) in [
        ("aud", json!("https://other.invalid/approvals/poll")),
        ("exp", json!(NOW)),
        ("exp", json!(1031)),
        ("iat", json!(1001)),
        ("sub", json!(installation(3))),
        ("jti", json!(Uuid::nil())),
    ] {
        let mut bad = home.clone();
        bad[field] = value;
        let response = running.poll_jwt(&poll_jwt(&bad, &keys(2).0)).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{field}");
        assert_eq!(response.bytes().await.unwrap().len(), 0);
    }
    assert_eq!(
        running
            .poll_jwt(&poll_jwt(&home, &keys(2).0))
            .await
            .status(),
        StatusCode::ACCEPTED
    );
}

#[tokio::test]
async fn poll_identity_is_only_the_single_bearer_on_the_fixed_path() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    let claims = op.poll_claims(&running, 2);
    let valid = poll_jwt(&claims, &keys(2).0);
    let endpoint = running.broker.poll_endpoint();
    let mut query = endpoint.clone();
    query.set_query(Some("extra=ignored"));
    let client = running.client();
    for request in [
        client.post(endpoint.clone()),
        client.post(query).bearer_auth(&valid),
        client.post(endpoint.clone()).bearer_auth(&valid).body("{}"),
        client
            .post(endpoint.clone())
            .bearer_auth(&valid)
            .header(header::AUTHORIZATION, format!("Bearer {valid}")),
    ] {
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    for (kind, kid) in [
        ("prism3d-installation-poll+jwt", "unregistered-key"),
        ("prism3d-approval-result+jwt", KID),
    ] {
        let wrong =
            jsonwebtoken::encode(&assertion_header(kind, kid), &claims, &keys(2).0).unwrap();
        assert_eq!(
            running.poll_jwt(&wrong).await.status(),
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        running.poll_jwt(&valid).await.status(),
        StatusCode::ACCEPTED
    );
}
