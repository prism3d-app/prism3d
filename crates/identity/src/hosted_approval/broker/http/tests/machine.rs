use super::*;

const START: &str = "/approvals/start";
const CANCEL: &str = "/approvals/cancel";
const ACKNOWLEDGE: &str = "/approvals/acknowledge";
const START_TYPE: &str = "prism3d-installation-start+jwt";
const CANCEL_TYPE: &str = "prism3d-installation-cancel+jwt";
const ACKNOWLEDGE_TYPE: &str = "prism3d-installation-acknowledge+jwt";

impl Running {
    async fn begin_https(&self, owner: u8, origin: &str, deadline: u64) -> Operation {
        let (host, pending, browser, tab) = self.prepare(owner, origin, deadline);
        let link = host
            .register(pending.request(), time(NOW), &self.server.client())
            .await
            .unwrap();
        Operation {
            host,
            pending,
            browser,
            tab,
            link,
        }
    }

    async fn exchange(&self, path: &str, jwt: &str) -> Response {
        self.client()
            .post(self.origin().join(path).unwrap())
            .bearer_auth(jwt)
            .send()
            .await
            .unwrap()
    }
}

fn sign(claims: &Value, kind: &str, owner: u8) -> String {
    jsonwebtoken::encode(&assertion_header(kind, KID), claims, &keys(owner).0).unwrap()
}

fn start_claims(running: &Running, op: &Operation, owner: u8, origin: &str) -> Value {
    let request = op.pending.request();
    let mut claims = op.poll_claims(running, owner);
    claims["aud"] = json!(running.origin().join(START).unwrap());
    claims["input"] = json!({
        "operation": "start",
        "origin": origin,
        "nonce": request.nonce(),
        "purpose": "sign-in",
        "expires_at": request.expires_at(),
    });
    claims
}

async fn refused(response: Response) {
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.bytes().await.unwrap().len(), 0);
}

#[tokio::test]
async fn machine_start_retries_the_same_review_link_without_extending_or_disclosing_it() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let home = running.begin_https(2, HOME_ORIGIN, 1025).await;
    let club = running.begin_https(3, CLUB_ORIGIN, 1300).await;
    let request = home.pending.request();

    assert_eq!(home.link.url.origin(), running.origin().origin());
    assert_ne!(home.link.url, club.link.url);
    let response = running
        .client()
        .get(home.link.url.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(home.poll(&running.server.client()).await.unwrap().is_none());
    assert!(matches!(
        club.host
            .register(request, time(NOW), &running.server.client())
            .await,
        Err(ApprovalError::RequestMismatch)
    ));
    let mut changed = start_claims(&running, &home, 2, HOME_ORIGIN);
    changed["input"]["expires_at"] = json!(1026);
    refused(
        running
            .exchange(START, &sign(&changed, START_TYPE, 2))
            .await,
    )
    .await;

    let running = fixture.restart(running).await;
    let retried = home
        .host
        .register(request, time(NOW), &running.server.client())
        .await
        .unwrap();
    assert_eq!(retried.url, home.link.url);
    assert_eq!(retried.comparison_code, home.link.comparison_code);
    fixture.clock.store(1025, Ordering::Relaxed);
    let response = running.client().get(retried.url).send().await.unwrap();
    refused(response).await;
    assert!(matches!(
        home.host
            .register(request, time(1025), &running.server.client())
            .await,
        Err(ApprovalError::Expired)
    ));
}

#[tokio::test]
async fn reusing_another_registrations_wire_request_id_does_not_reveal_or_modify_its_approval() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let same_id = start_claims(&running, &home, 3, CLUB_ORIGIN);
    let response = running
        .exchange(START, &sign(&same_id, START_TYPE, 3))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let club: HostedLink = response.json().await.unwrap();
    assert_ne!(club.url, home.link.url);

    let mut cancel = home.poll_claims(&running, 3);
    cancel["aud"] = json!(running.origin().join(CANCEL).unwrap());
    let response = running
        .exchange(CANCEL, &sign(&cancel, CANCEL_TYPE, 3))
        .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let response = running.client().get(club.url).send().await.unwrap();
    refused(response).await;
    assert!(home.poll(&running.server.client()).await.unwrap().is_none());
}

#[tokio::test]
async fn a_machine_assertion_is_bound_to_both_type_and_audience_and_is_one_use_across_restart() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let start = start_claims(&running, &home, 2, HOME_ORIGIN);
    let mut cancel = home.poll_claims(&running, 2);
    let poll = poll_jwt(&cancel, &keys(2).0);
    refused(running.exchange(CANCEL, &poll).await).await;
    refused(
        running
            .exchange(CANCEL, &sign(&cancel, CANCEL_TYPE, 2))
            .await,
    )
    .await;
    cancel["aud"] = json!(running.origin().join(CANCEL).unwrap());
    refused(
        running
            .exchange(CANCEL, &sign(&cancel, START_TYPE, 2))
            .await,
    )
    .await;

    // An authenticated start response (as if the initiating tab never received it).
    let start_jwt = sign(&start, START_TYPE, 2);
    let response = running.exchange(START, &start_jwt).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let reply: HostedLink = response.json().await.unwrap();
    assert_eq!(reply.url, home.link.url);
    assert_eq!(reply.comparison_code, home.link.comparison_code);
    let running = fixture.restart(running).await;
    refused(running.exchange(START, &start_jwt).await).await;

    cancel["jti"] = start["jti"].clone();
    refused(
        running
            .exchange(CANCEL, &sign(&cancel, CANCEL_TYPE, 2))
            .await,
    )
    .await;
    assert!(home.poll(&running.server.client()).await.unwrap().is_none());
}

#[tokio::test]
async fn a_refused_authenticated_start_consumes_its_receipt() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let mut claims = start_claims(&running, &home, 2, CLUB_ORIGIN);
    refused(running.exchange(START, &sign(&claims, START_TYPE, 2)).await).await;
    claims["input"]["origin"] = json!(HOME_ORIGIN);
    refused(running.exchange(START, &sign(&claims, START_TYPE, 2)).await).await;
    claims["jti"] = json!(Uuid::new_v4());
    assert_eq!(
        running
            .exchange(START, &sign(&claims, START_TYPE, 2))
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn an_authenticated_machine_request_requires_the_inputs_of_its_own_operation() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let mut claims = start_claims(&running, &home, 2, HOME_ORIGIN);
    let start_input = claims.as_object_mut().unwrap().remove("input").unwrap();
    refused(running.exchange(START, &sign(&claims, START_TYPE, 2)).await).await;

    claims["aud"] = json!(running.origin().join(CANCEL).unwrap());
    claims["input"] = start_input;
    refused(
        running
            .exchange(CANCEL, &sign(&claims, CANCEL_TYPE, 2))
            .await,
    )
    .await;

    claims["aud"] = json!(running.origin().join(ACKNOWLEDGE).unwrap());
    let wrong = sign(&claims, ACKNOWLEDGE_TYPE, 2);
    refused(running.exchange(ACKNOWLEDGE, &wrong).await).await;
    claims["input"] = json!({ "operation": "acknowledge", "result_id": Uuid::nil() });
    let nil = sign(&claims, ACKNOWLEDGE_TYPE, 2);
    refused(running.exchange(ACKNOWLEDGE, &nil).await).await;
    assert!(home.poll(&running.server.client()).await.unwrap().is_none());
}

#[tokio::test]
async fn machine_cancellation_withholds_the_signed_result_and_cannot_be_reversed() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let mut home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let club = running.begin_https(3, CLUB_ORIGIN, 1300).await;
    let retrieved = approve(&home, "google", &running, &fixture).await;
    let request = home.pending.request().clone();
    let mut cross = home.poll_claims(&running, 3);
    cross["aud"] = json!(running.origin().join(CANCEL).unwrap());
    refused(
        running
            .exchange(CANCEL, &sign(&cross, CANCEL_TYPE, 3))
            .await,
    )
    .await;
    let verified = home.finish(retrieved);
    home.host
        .cancel(&request, time(NOW), &running.server.client())
        .await
        .unwrap();

    let running = fixture.restart(running).await;
    let http = running.server.client();
    home.host.cancel(&request, time(NOW), &http).await.unwrap();
    let poll = poll_jwt(&home.poll_claims(&running, 2), &keys(2).0);
    refused(running.poll_jwt(&poll).await).await;
    assert!(matches!(
        home.host.register(&request, time(NOW), &http).await,
        Err(ApprovalError::BrokerDenied)
    ));
    assert!(matches!(
        home.host
            .acknowledge(&request, verified.result_id(), time(NOW), &http)
            .await,
        Err(ApprovalError::BrokerDenied)
    ));
    assert!(club.poll(&http).await.unwrap().is_none());
}

#[tokio::test]
async fn acknowledgement_names_the_exact_result_and_withholds_it_on_a_fresh_retry() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let mut home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let mut club = running.begin_https(3, CLUB_ORIGIN, 1300).await;
    let retrieved = approve(&home, "google", &running, &fixture).await;
    let club_result = approve(&club, "github", &running, &fixture).await;
    let http = running.server.client();
    let wrong = club.finish(club_result).result_id();
    let accepted = home.finish(retrieved).result_id();
    let request = home.pending.request();
    assert!(matches!(
        home.host
            .acknowledge(request, wrong, time(NOW), &http)
            .await,
        Err(ApprovalError::BrokerDenied)
    ));

    let mut claims = home.poll_claims(&running, 3);
    claims["aud"] = json!(running.origin().join(ACKNOWLEDGE).unwrap());
    claims["input"] = json!({ "operation": "acknowledge", "result_id": accepted });
    refused(
        running
            .exchange(ACKNOWLEDGE, &sign(&claims, ACKNOWLEDGE_TYPE, 3))
            .await,
    )
    .await;
    let poll = poll_jwt(&home.poll_claims(&running, 2), &keys(2).0);
    assert_eq!(running.poll_jwt(&poll).await.status(), StatusCode::OK);

    home.host
        .acknowledge(request, accepted, time(NOW), &http)
        .await
        .unwrap();
    let running = fixture.restart(running).await;
    let http = running.server.client();
    home.host
        .acknowledge(request, accepted, time(NOW), &http)
        .await
        .unwrap();
    let poll = poll_jwt(&home.poll_claims(&running, 2), &keys(2).0);
    refused(running.poll_jwt(&poll).await).await;
    let club_poll = poll_jwt(&club.poll_claims(&running, 3), &keys(3).0);
    assert_eq!(running.poll_jwt(&club_poll).await.status(), StatusCode::OK);
    assert!(matches!(
        home.host.cancel(request, time(NOW), &http).await,
        Err(ApprovalError::BrokerDenied)
    ));
}

#[tokio::test]
async fn terminal_operations_reject_raw_replays_even_after_success() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let cancelled = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let mut acknowledged = running.begin_https(3, CLUB_ORIGIN, 1300).await;
    let retrieved = approve(&acknowledged, "github", &running, &fixture).await;
    let result = acknowledged.finish(retrieved).result_id();
    for (op, path, kind, owner, result) in [
        (&cancelled, CANCEL, CANCEL_TYPE, 2, None),
        (
            &acknowledged,
            ACKNOWLEDGE,
            ACKNOWLEDGE_TYPE,
            3,
            Some(result),
        ),
    ] {
        let mut claims = op.poll_claims(&running, owner);
        let endpoint = running.origin().join(path).unwrap();
        claims["aud"] = json!(endpoint);
        if let Some(result) = result {
            claims["input"] = json!({ "operation": "acknowledge", "result_id": result });
        }
        let jwt = sign(&claims, kind, owner);
        let response = running.exchange(path, &jwt).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.bytes().await.unwrap().len(), 0);
        refused(running.exchange(path, &jwt).await).await;
    }
}

#[tokio::test]
async fn a_stalled_broker_writer_times_out_without_spending_the_assertion() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let home = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let claims = start_claims(&running, &home, 2, HOME_ORIGIN);
    let jwt = sign(&claims, START_TYPE, 2);
    let writer = running.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();

    let arrived = Arc::new(tokio::sync::Notify::new());
    let signal = arrived.clone();
    let router = running.broker.router().layer(axum::middleware::from_fn(
        move |request: axum::extract::Request, next: axum::middleware::Next| {
            let signal = signal.clone();
            async move {
                signal.notify_one();
                next.run(request).await
            }
        },
    ));
    // A second fixture listener lets us observe when the router begins handling the TLS request.
    let listener = tls::Loopback::bind().await;
    let endpoint = url(listener.address).join(START).unwrap();
    let server = listener.serve(router);
    let mut request = std::pin::pin!(server.client().0.post(endpoint).bearer_auth(&jwt).send());
    tokio::select! {
        _ = arrived.notified() => (),
        _ = &mut request => panic!("the request ended before it reached the broker"),
    }

    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(5)).await;
    let response = request.await.unwrap();
    tokio::time::resume();
    assert_eq!(response.status(), StatusCode::REQUEST_TIMEOUT);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    writer.rollback().await.unwrap();
    let response = running.exchange(START, &jwt).await;
    assert_eq!(response.status(), StatusCode::OK);
    let link: HostedLink = response.json().await.unwrap();
    assert_eq!(link.url, home.link.url);
}

#[tokio::test]
async fn start_and_terminal_routes_accept_neither_unsigned_input_nor_a_query() {
    let fixture = Fixture::new().await;
    let running = fixture.start(tls::Loopback::bind().await).await;
    let mut op = running.begin_https(2, HOME_ORIGIN, 1300).await;
    let retrieved = approve(&op, "github", &running, &fixture).await;
    let result = op.finish(retrieved).result_id();
    for (path, kind) in [
        (START, START_TYPE),
        (CANCEL, CANCEL_TYPE),
        (ACKNOWLEDGE, ACKNOWLEDGE_TYPE),
    ] {
        let mut claims = start_claims(&running, &op, 2, HOME_ORIGIN);
        let endpoint = running.origin().join(path).unwrap();
        claims["aud"] = json!(endpoint);
        match path {
            START => (),
            CANCEL => {
                claims.as_object_mut().unwrap().remove("input");
            }
            ACKNOWLEDGE => {
                claims["input"] = json!({
                    "operation": "acknowledge",
                    "result_id": result,
                });
            }
            _ => unreachable!(),
        }
        let jwt = sign(&claims, kind, 2);
        let client = running.client();
        let mut query = endpoint.clone();
        query.set_query(Some("request_id=elsewhere"));
        for request in [
            client.post(endpoint.clone()),
            client.post(query).bearer_auth(&jwt),
            client.post(endpoint.clone()).bearer_auth(&jwt).body("{}"),
            client
                .post(endpoint)
                .bearer_auth(&jwt)
                .header(header::AUTHORIZATION, format!("Bearer {jwt}")),
        ] {
            refused(request.send().await.unwrap()).await;
        }
    }
    let jwt = poll_jwt(&op.poll_claims(&running, 2), &keys(2).0);
    assert_eq!(running.poll_jwt(&jwt).await.status(), StatusCode::OK);
}
