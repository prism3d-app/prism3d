use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, post};
use uuid::Uuid;

use super::broker::{Broker, GITHUB_SUBJECT, HOME_SUBJECT, ProviderEvidence, time};
use super::*;

pub(in crate::hosted_approval) mod tls;

#[derive(Clone)]
struct Issuer {
    endpoint: Url,
    broker: Arc<Mutex<Broker>>,
    clock: fn() -> ServerTime,
}

async fn poll_broker(State(issuer): State<Issuer>, headers: HeaderMap, body: Bytes) -> Response {
    assert_eq!(headers[header::ACCEPT], "application/jwt");
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert!(
        body.is_empty(),
        "the signed assertion is the entire poll input"
    );
    let jwt = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let Some(jwt) = jwt else {
        return StatusCode::FORBIDDEN.into_response();
    };
    match issuer
        .broker
        .lock()
        .unwrap()
        .poll(issuer.endpoint, jwt, (issuer.clock)())
    {
        PollReply::Pending => StatusCode::ACCEPTED.into_response(),
        PollReply::Denied => StatusCode::FORBIDDEN.into_response(),
        PollReply::Approved(jwt) => {
            ([(header::CONTENT_TYPE, "application/jwt")], jwt).into_response()
        }
    }
}

struct Operation {
    workshop: HostedApprovals,
    pending: PendingApproval,
    browser: BrowserProof,
    tab: TabProof,
}

impl Operation {
    fn start(workshop: HostedApprovals) -> Self {
        let browser = BrowserProof::from_bytes([4; 32]);
        let tab = TabProof::from_bytes([5; 32]);
        let pending = workshop
            .start(ApprovalPurpose::SignIn, &browser, &tab, time(1000), None)
            .unwrap();
        Self {
            workshop,
            pending,
            browser,
            tab,
        }
    }

    async fn retrieve(
        &self,
        client: &ApprovalHttp,
    ) -> Result<Option<RetrievedApproval>, ApprovalError> {
        self.workshop
            .poll(&self.pending, time(1003))
            .unwrap()
            .retrieve(client)
            .await
    }

    fn finish(&mut self, result: RetrievedApproval) -> Result<VerifiedApproval, ApprovalError> {
        self.workshop.finish(
            &mut self.pending,
            result,
            &self.browser,
            &self.tab,
            time(1004),
        )
    }
}

pub(in crate::hosted_approval) fn endpoint(addr: SocketAddr) -> Url {
    Url::parse(&format!(
        "https://identity.invalid:{}/approvals/poll",
        addr.port()
    ))
    .unwrap()
}

async fn stub(poll: MethodRouter) -> (Operation, tls::Server) {
    stub_at("/approvals/poll", poll).await
}

async fn stub_at(path: &str, handler: MethodRouter) -> (Operation, tls::Server) {
    let listener = tls::Loopback::bind().await;
    let mut broker = Broker::at(endpoint(listener.address));
    let op = Operation::start(broker.workshop(2, "home"));
    let server = listener.serve(Router::new().route(path, handler));
    (op, server)
}

pub(in crate::hosted_approval) fn broker_router(
    endpoint: Url,
    broker: Arc<Mutex<Broker>>,
    clock: fn() -> ServerTime,
) -> Router {
    Router::new()
        .route("/approvals/poll", post(poll_broker))
        .with_state(Issuer {
            endpoint,
            broker,
            clock,
        })
}

#[tokio::test]
async fn real_https_retries_return_the_same_approval_only_for_the_registered_workshop() {
    let listener = tls::Loopback::bind().await;
    let endpoint = endpoint(listener.address);
    let mut broker = Broker::at(endpoint.clone());
    let mut home = Operation::start(broker.workshop(2, "home"));
    let mut club = Operation::start(broker.workshop(3, "club"));
    for (op, provider) in [
        (&home, ProviderEvidence::Google),
        (&club, ProviderEvidence::GitHub),
    ] {
        broker.register(op.pending.request());
        broker.provider_return(op.pending.request().id(), provider);
    }
    let broker = Arc::new(Mutex::new(broker));
    let route = broker_router(endpoint, broker.clone(), || time(1003));
    let server = listener.serve(route);
    let client = server.client();
    assert!(home.retrieve(&client).await.unwrap().is_none());
    assert!(club.retrieve(&client).await.unwrap().is_none());

    let [home_result, club_result] = [&home, &club].map(|op| {
        broker
            .lock()
            .unwrap()
            .confirm(op.pending.request().id(), time(1002))
    });
    let home_token = home.retrieve(&client).await.unwrap().unwrap();
    let home_retry = home.retrieve(&client).await.unwrap().unwrap();
    let club_token = club.retrieve(&client).await.unwrap().unwrap();
    assert_eq!(
        home_token.0, home_retry.0,
        "a new poll reuses the broker's decision"
    );
    assert!(
        matches!(club.finish(home_retry), Err(ApprovalError::Unverified(error))
        if error.kind() == &jsonwebtoken::errors::ErrorKind::InvalidAudience)
    );

    for (op, reply, subject, confirmation) in [
        (&mut club, club_token, GITHUB_SUBJECT, club_result),
        (&mut home, home_token, HOME_SUBJECT, home_result),
    ] {
        let approval = op.finish(reply).unwrap();
        assert_eq!(
            approval.subject(),
            PairwiseSubject(Uuid::from_u128(subject))
        );
        assert_eq!(approval.request_id(), op.pending.request().id());
        assert_eq!(approval.expires_at(), time(1300));
        assert_eq!(serde_json::json!(approval.result_id()), confirmation["jti"]);
    }
}

#[tokio::test]
async fn a_redirect_cannot_forward_the_single_use_poll_assertion() {
    let listener = tls::Loopback::bind().await;
    let mut broker = Broker::at(endpoint(listener.address));
    let op = Operation::start(broker.workshop(2, "home"));
    let redirected = Router::new()
        .route(
            "/approvals/poll",
            post(|| async {
                (
                    StatusCode::TEMPORARY_REDIRECT,
                    [(header::LOCATION, "/not-the-pinned-endpoint")],
                )
            }),
        )
        .route(
            "/not-the-pinned-endpoint",
            post(|| async { StatusCode::ACCEPTED }),
        );
    let server = listener.serve(redirected);
    assert!(matches!(
        op.retrieve(&server.client()).await,
        Err(ApprovalError::Transport(
            PollTransportError::UnexpectedStatus(StatusCode::TEMPORARY_REDIRECT)
        ))
    ));
}

#[tokio::test]
async fn a_tls_certificate_must_name_the_pin_even_when_its_chain_is_trusted() {
    let listener = tls::Loopback::bind().await;
    let mut wrong = endpoint(listener.address);
    wrong.set_host(Some("different.invalid")).unwrap();
    let mut broker = Broker::at(wrong);
    let op = Operation::start(broker.workshop(2, "home"));
    let server = listener
        .serve(Router::new().route("/approvals/poll", post(|| async { StatusCode::ACCEPTED })));
    assert!(matches!(op.retrieve(&server.client()).await,
        Err(ApprovalError::Transport(PollTransportError::Request(error))) if error.is_connect()));
}

#[tokio::test]
async fn the_default_transport_refuses_an_untrusted_certificate_even_for_the_right_host() {
    let (op, server) = stub(post(|| async { StatusCode::ACCEPTED })).await;
    // Check the production client's trust roots without a DNS request. The fixture
    // certificate names the IP too; only its trust chain should fail.
    let client = ApprovalHttp::new().unwrap();
    let mut poll = op.workshop.poll(&op.pending, time(1003)).unwrap();
    poll.endpoint.set_ip_host(server.address().ip()).unwrap();
    let Err(ApprovalError::Transport(PollTransportError::Request(error))) =
        poll.retrieve(&client).await
    else {
        panic!("untrusted TLS must fail before the broker can answer");
    };
    let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(&error);
    while let Some(current) = cause {
        if let Some(tls) = current.downcast_ref::<rustls::Error>() {
            assert_eq!(
                tls,
                &rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer)
            );
            return;
        }
        // std::io::Error delegates source() to its inner error; inspect the
        // inner error itself so the TLS error is not skipped.
        cause = current
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::get_ref)
            .map(|inner| inner as &dyn std::error::Error)
            .or_else(|| current.source());
    }
    panic!("the connection must fail certificate verification");
}

#[tokio::test]
async fn a_streamed_result_body_cannot_exceed_the_assertion_limit() {
    let oversized = post(|| async {
        let chunks = [
            Ok::<_, Infallible>(Bytes::from(vec![b'a'; 4096])),
            Ok(Bytes::from_static(b"b")),
        ];
        (
            [(header::CONTENT_TYPE, "application/jwt")],
            Body::from_stream(futures_util::stream::iter(chunks)),
        )
    });
    let (op, server) = stub(oversized).await;
    assert!(matches!(
        op.retrieve(&server.client()).await,
        Err(ApprovalError::Transport(
            PollTransportError::ResponseTooLarge
        ))
    ));
}

#[tokio::test]
async fn approval_body_must_have_one_jwt_content_type() {
    let (op, server) = stub(post(|| async {
        let mut response = ([(header::CONTENT_TYPE, "application/jwt")], "").into_response();
        response
            .headers_mut()
            .append(header::CONTENT_TYPE, "application/jwt".parse().unwrap());
        response
    }))
    .await;
    assert!(matches!(
        op.retrieve(&server.client()).await,
        Err(ApprovalError::Transport(PollTransportError::ContentType))
    ));
}

#[tokio::test]
async fn approval_body_must_be_text() {
    let (op, server) = stub(post(|| async {
        (
            [(header::CONTENT_TYPE, "application/jwt")],
            Bytes::from_static(&[0xff]),
        )
    }))
    .await;
    assert!(matches!(
        op.retrieve(&server.client()).await,
        Err(ApprovalError::Transport(PollTransportError::Encoding(_)))
    ));
}

#[tokio::test]
async fn a_forbidden_https_response_cannot_supply_evidence() {
    let (op, server) = stub(post(|| async { StatusCode::FORBIDDEN })).await;
    assert!(matches!(
        op.retrieve(&server.client()).await,
        Err(ApprovalError::BrokerDenied)
    ));
}

#[tokio::test]
async fn an_unfinished_response_body_cannot_outwait_the_attempt() {
    let at_body = Arc::new(tokio::sync::Notify::new());
    let signal = at_body.clone();
    let stalled = post(move || async move {
        let body = Body::from_stream(futures_util::stream::poll_fn(move |_| {
            signal.notify_one();
            std::task::Poll::<Option<Result<Bytes, Infallible>>>::Pending
        }));
        ([(header::CONTENT_TYPE, "application/jwt")], body)
    });
    let (op, server) = stub(stalled).await;
    let client = server.client();
    let mut reply = std::pin::pin!(op.retrieve(&client));
    tokio::select! {
        _ = at_body.notified() => (),
        result = &mut reply => panic!("the poll ended before reading the streamed response: {result:?}"),
    }
    // Move the runtime clock only after the socket and TLS have progressed to the body.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(5)).await;
    assert!(matches!(reply.await, Err(ApprovalError::Timeout(_))));
}

#[tokio::test]
async fn a_start_redirect_cannot_forward_installation_authentication() {
    let (op, server) = stub_at(
        "/approvals/start",
        post(|| async {
            (
                StatusCode::TEMPORARY_REDIRECT,
                [(header::LOCATION, "/approvals/poll")],
            )
        }),
    )
    .await;
    let reply = op
        .workshop
        .register(op.pending.request(), time(1000), &server.client())
        .await;
    assert!(matches!(
        reply,
        Err(ApprovalError::Transport(
            PollTransportError::UnexpectedStatus(StatusCode::TEMPORARY_REDIRECT)
        ))
    ));
}

#[tokio::test]
async fn broker_start_can_only_supply_a_fixed_hosted_review_link() {
    for (wrong_port, path, query, code) in [
        (false, "/somewhere/else", None, "001ABC"),
        (
            true,
            "/approvals/show/00000000-0000-0000-0000-000000000001",
            None,
            "001ABC",
        ),
        (
            false,
            "/approvals/show/00000000-0000-0000-0000-000000000001",
            Some("next=other"),
            "001ABC",
        ),
        (
            false,
            "/approvals/show/00000000-0000-0000-0000-000000000000",
            None,
            "001ABC",
        ),
        (
            false,
            "/approvals/show/00000000-0000-0000-0000-000000000001",
            None,
            "not-a-code",
        ),
    ] {
        let listener = tls::Loopback::bind().await;
        let poll = endpoint(listener.address);
        let mut review = poll.clone();
        if wrong_port {
            review.set_port(Some(1)).unwrap();
        }
        review.set_path(path);
        review.set_query(query);
        let op = Operation::start(Broker::at(poll).workshop(2, "home"));
        let router = Router::new().route(
            "/approvals/start",
            post(move || async move {
                axum::Json(serde_json::json!({ "url": review, "comparison_code": code }))
            }),
        );
        let server = listener.serve(router);
        let reply = op
            .workshop
            .register(op.pending.request(), time(1000), &server.client())
            .await;
        assert!(matches!(
            reply,
            Err(ApprovalError::Transport(PollTransportError::InvalidLink))
        ));
    }
}

#[tokio::test]
async fn a_streamed_start_reply_cannot_exceed_the_body_bound() {
    let chunks = [
        Ok::<_, Infallible>(Bytes::from(vec![b' '; 4096])),
        Ok(Bytes::from_static(b" ")),
    ];
    let (op, server) = stub_at(
        "/approvals/start",
        post(move || async move {
            (
                [(header::CONTENT_TYPE, "application/json")],
                Body::from_stream(futures_util::stream::iter(chunks)),
            )
        }),
    )
    .await;
    let reply = op
        .workshop
        .register(op.pending.request(), time(1000), &server.client())
        .await;
    assert!(matches!(
        reply,
        Err(ApprovalError::Transport(
            PollTransportError::ResponseTooLarge
        ))
    ));
}

#[tokio::test]
async fn a_stalled_start_reply_cannot_outlive_the_requests_shorter_deadline() {
    let at_body = Arc::new(tokio::sync::Notify::new());
    let signal = at_body.clone();
    let stalled = post(move || async move {
        let body = Body::from_stream(futures_util::stream::poll_fn(move |_| {
            signal.notify_one();
            std::task::Poll::<Option<Result<Bytes, Infallible>>>::Pending
        }));
        ([(header::CONTENT_TYPE, "application/json")], body)
    });
    let (op, server) = stub_at("/approvals/start", stalled).await;
    let short = op
        .workshop
        .start(
            ApprovalPurpose::SignIn,
            &op.browser,
            &op.tab,
            time(1000),
            Some(time(1001)),
        )
        .unwrap();
    let client = server.client();
    let mut reply = std::pin::pin!(op.workshop.register(short.request(), time(1000), &client));
    tokio::select! {
        _ = at_body.notified() => (),
        _ = &mut reply => panic!("the start request ended before the response body"),
    }
    // Advance only after the TLS response has reached the first streamed body frame.
    tokio::time::pause();
    let before = tokio::time::Instant::now();
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(matches!(reply.await, Err(ApprovalError::Timeout(_))));
    assert_eq!(before.elapsed(), Duration::from_secs(1));
}
