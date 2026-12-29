use super::upstream::Fault;
use super::*;
use crate::hosted_approval::broker::{BrokerAction, BrokerAttempt, BrokerOutcome};

#[tokio::test]
async fn the_provider_hint_filters_the_buttons_without_approving_the_request() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    let google = op.start_url("google");
    let github = op.start_url("github");
    for (hint, expected) in [
        (None, vec![google.clone(), github.clone()]),
        (Some("provider=google"), vec![google]),
        (Some("provider=github"), vec![github]),
    ] {
        let mut review = op.link.url.clone();
        review.set_query(hint);
        let page = running.client().get(review.clone()).send().await.unwrap();
        assert_eq!(page.status(), StatusCode::OK);
        let html = page.text().await.unwrap();
        let actions: Vec<_> = html
            .split("<form ")
            .skip(1)
            .map(|form| {
                let (_, value) = form.split_once("action='").unwrap();
                let (path, _) = value.split_once('\'').unwrap();
                review.join(path).unwrap()
            })
            .collect();
        assert_eq!(actions, expected);
    }
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
}

#[tokio::test]
async fn provider_return_and_navigation_do_not_approve_without_same_browser_matching_confirmation()
{
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let mut op = running.begin(2, HOME_ORIGIN, 1300).await;
    let invitation = running
        .client()
        .get(op.link.url.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(invitation.status(), StatusCode::OK);
    assert_eq!(invitation.headers()[header::REFERRER_POLICY], "no-referrer");
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    let callback = op.browser_start("google", &running, &fixture).await;
    let copied = running
        .client()
        .get(callback.url.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(copied.status(), StatusCode::FORBIDDEN);
    let mut mixed = callback.url.clone();
    mixed.set_path("/approvals/callback/github");
    let switched = running
        .client()
        .get(mixed)
        .header(header::COOKIE, &callback.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(switched.status(), StatusCode::FORBIDDEN);
    let review = callback.review(&running).await;
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    assert_eq!(
        callback.get(&running).await.status(),
        StatusCode::FORBIDDEN,
        "one-use callback"
    );

    let running = fixture.restart(running).await;
    let origin = running.origin().origin().ascii_serialization();
    let no_cookie = running
        .client()
        .post(review.clone())
        .header(header::ORIGIN, &origin)
        .form(&[("comparison_code", &op.link.comparison_code)])
        .send()
        .await
        .unwrap();
    assert_eq!(no_cookie.status(), StatusCode::FORBIDDEN);
    for (site, code) in [
        (
            "https://not-the-broker.invalid",
            op.link.comparison_code.as_str(),
        ),
        (origin.as_str(), "WRONG!"),
    ] {
        assert_eq!(
            callback
                .confirm(&running, review.clone(), site, code)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    let (first, second) = tokio::join!(
        callback.confirm(&running, review.clone(), &origin, &op.link.comparison_code),
        callback.confirm(&running, review.clone(), &origin, &op.link.comparison_code),
    );
    let mut statuses = [first.status(), second.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::FORBIDDEN]);
    let result = op.poll(&running.server.client()).await.unwrap().unwrap();
    assert_eq!(op.finish(result).purpose(), ApprovalPurpose::SignIn);
}

#[tokio::test]
async fn a_provider_callback_cannot_keep_a_browser_approval_alive_past_its_deadline() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let pending = running.begin(2, HOME_ORIGIN, 1001).await;
    let callback = pending.browser_start("github", &running, &fixture).await;
    let confirm = callback.review(&running).await;
    fixture.clock.store(1001, Ordering::Relaxed);
    let response = callback
        .confirm(
            &running,
            confirm,
            &running.origin().origin().ascii_serialization(),
            &pending.link.comparison_code,
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(matches!(
        pending.poll(&running.server.client()).await,
        Err(ApprovalError::BrokerDenied)
    ));
}

#[tokio::test]
async fn cancelled_browser_approval_stays_unavailable_after_restart() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let pending = running.begin(2, HOME_ORIGIN, 1300).await;
    let callback = pending.browser_start("github", &running, &fixture).await;
    let confirm = callback.review(&running).await;
    let workshop = workshop(2, HOME_ORIGIN);
    let cancel = BrokerAttempt::verified(
        &workshop,
        pending.pending.request().id(),
        BrokerAction::Cancel,
        Uuid::new_v4(),
        time(1020),
    );
    assert!(matches!(
        running
            .broker
            .state
            .store
            .act(cancel, || time(NOW))
            .await
            .unwrap(),
        BrokerOutcome::Cancelled
    ));
    let running = fixture.restart(running).await;
    let response = callback
        .confirm(
            &running,
            confirm,
            &running.origin().origin().ascii_serialization(),
            &pending.link.comparison_code,
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(matches!(
        pending.poll(&running.server.client()).await,
        Err(ApprovalError::BrokerDenied)
    ));
}

#[tokio::test]
async fn provider_rejection_or_outage_leaves_no_approval_and_a_new_ceremony_can_recover() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    for fault in [
        Fault::GoogleNonce,
        Fault::GoogleAudience,
        Fault::GoogleIssuer,
        Fault::GoogleExpiry,
        Fault::GoogleKey,
        Fault::GoogleSignature,
    ] {
        fixture.provider.fault(fault);
        let callback = op.browser_start("google", &running, &fixture).await;
        assert_eq!(
            callback.get(&running).await.status(),
            StatusCode::FORBIDDEN,
            "{fault:?}"
        );
        assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    }
    fixture.provider.fault(Fault::Outage);
    let callback = op.browser_start("google", &running, &fixture).await;
    let response = callback.get(&running).await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "provider_unavailable"
    );
    fixture.provider.fault(Fault::None);
    let _ = approve(&op, "google", &running, &fixture).await;
}

#[tokio::test]
async fn github_does_not_accept_a_scoped_token_or_a_string_subject() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(3, CLUB_ORIGIN, 1300).await;
    for (fault, status) in [
        (Fault::GithubScope, StatusCode::FORBIDDEN),
        (Fault::GithubId, StatusCode::BAD_GATEWAY),
    ] {
        fixture.provider.fault(fault);
        let callback = op.browser_start("github", &running, &fixture).await;
        assert_eq!(callback.get(&running).await.status(), status, "{fault:?}");
        assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    }
}

#[tokio::test]
async fn provider_starts_are_bounded_per_request_without_blocking_other_requests() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    let another = running.begin(2, HOME_ORIGIN, 1300).await;
    let client = running.client();
    let origin = running.origin().origin().ascii_serialization();
    for _ in 0..8 {
        let redirect = client
            .post(op.start_url("github"))
            .header(header::ORIGIN, &origin)
            .send()
            .await
            .unwrap();
        assert_eq!(redirect.status(), StatusCode::SEE_OTHER);
    }
    let blocked = client
        .post(op.start_url("github"))
        .header(header::ORIGIN, &origin)
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    let peer = client
        .post(another.start_url("github"))
        .header(header::ORIGIN, &origin)
        .send()
        .await
        .unwrap();
    assert_eq!(peer.status(), StatusCode::SEE_OTHER);
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
}

#[tokio::test]
async fn malformed_browser_inputs_return_no_parser_data_or_approval() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    let callback = op.browser_start("github", &running, &fixture).await;
    let client = running.client();
    let mut invalid = callback.url.clone();
    invalid.set_query(Some("state=not-a-uuid&code=discard-this-query-value"));
    let rejected = client.get(invalid).send().await.unwrap();
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    assert_eq!(rejected.bytes().await.unwrap().len(), 0);

    let review = callback.review(&running).await;
    let origin = running.origin().origin().ascii_serialization();
    let rejected = client
        .post(review.clone())
        .header(header::ORIGIN, &origin)
        .header(header::COOKIE, &callback.cookie)
        .form(&[("unexpected", "discard-this-form-value")])
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    assert_eq!(rejected.bytes().await.unwrap().len(), 0);
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    let approved = callback
        .confirm(&running, review, &origin, &op.link.comparison_code)
        .await;
    assert_eq!(approved.status(), StatusCode::OK);
}
