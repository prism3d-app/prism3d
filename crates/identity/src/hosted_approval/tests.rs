pub(super) mod broker;
pub(super) mod https;
mod trust;

use std::net::{IpAddr, Ipv4Addr};

use jsonwebtoken::errors::ErrorKind;
use serde_json::json;
use uuid::Uuid;

use super::*;
use broker::{
    Broker, CLUB_SUBJECT, ENDPOINT, GITHUB_SUBJECT, HOME_SUBJECT, ISSUER, ProviderEvidence,
    club_poll_for, time,
};

const PRIVATE_ADDRESS: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 40));

tokio::task_local! {
    pub(super) static CUTOFF_TIME: std::cell::Cell<DateTime<Utc>>;
}

pub(super) async fn wait_for_block(
    pool: &sqlx::PgPool,
    blocker: i32,
) -> Result<(), tokio::time::error::Elapsed> {
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let blocked: bool = sqlx::query_scalar(
                "select exists (select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)))",
            )
            .bind(blocker)
            .fetch_one(pool)
            .await
            .unwrap();
            if blocked {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
}

struct Workshop {
    private_address: IpAddr,
    host: HostedApprovals,
}

struct Fixture {
    broker: Broker,
    home: Workshop,
    club: Workshop,
    browser: BrowserProof,
    tab: TabProof,
}

impl Fixture {
    fn new() -> Self {
        let mut broker = Broker::new();
        let home = Workshop {
            private_address: PRIVATE_ADDRESS,
            host: broker.workshop(2, "home"),
        };
        let club = Workshop {
            private_address: PRIVATE_ADDRESS,
            host: broker.workshop(3, "club"),
        };
        Self {
            broker,
            home,
            club,
            browser: BrowserProof::from_bytes([4; 32]),
            tab: TabProof::from_bytes([5; 32]),
        }
    }

    fn home_approval(&mut self, purpose: ApprovalPurpose) -> PendingApproval {
        let pending = self
            .home
            .host
            .start(purpose, &self.browser, &self.tab, time(1000), None)
            .unwrap();
        self.broker.register(pending.request());
        pending
    }

    fn home_result(&mut self, pending: &PendingApproval) -> serde_json::Value {
        let id = pending.request().id();
        self.broker.provider_return(id, ProviderEvidence::Google);
        self.broker.confirm(id, time(1002))
    }
}

async fn poll(
    host: &HostedApprovals,
    broker: &mut Broker,
    pending: &PendingApproval,
) -> Option<RetrievedApproval> {
    host.poll(pending, time(1003))
        .unwrap()
        .retrieve_with(async |endpoint, assertion| {
            Ok(broker.poll(endpoint, assertion.as_jwt(), time(1003)))
        })
        .await
        .unwrap()
}

async fn delivered(
    host: &HostedApprovals,
    pending: &PendingApproval,
    token: String,
) -> RetrievedApproval {
    // Stand in for an outbound transport delivering a response not yet trusted by the Host.
    host.poll(pending, time(1003))
        .unwrap()
        .retrieve_with(async |_, _| Ok(PollReply::Approved(token)))
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn provider_return_only_becomes_evidence_after_confirmation_and_outbound_poll() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let id = pending.request().id();
    fixture.broker.provider_return(id, ProviderEvidence::Google);
    assert_eq!(pending.request().expires_at(), time(1300));
    assert!(
        poll(&fixture.home.host, &mut fixture.broker, &pending)
            .await
            .is_none()
    );

    let signed = fixture.broker.confirm(id, time(1002));
    let result = poll(&fixture.home.host, &mut fixture.broker, &pending)
        .await
        .unwrap();
    assert_eq!(format!("{result:?}"), "RetrievedApproval { .. }");
    let approval = fixture
        .home
        .host
        .finish(
            &mut pending,
            result,
            &fixture.browser,
            &fixture.tab,
            time(1004),
        )
        .unwrap();
    assert_eq!(
        approval.subject(),
        PairwiseSubject(Uuid::from_u128(HOME_SUBJECT))
    );
    assert_eq!(approval.issuer(), ISSUER);
    assert_eq!(approval.provider(), super::HostedProvider::Google);
    assert_eq!(approval.installation(), pending.request().installation());
    assert_eq!(approval.request_id(), id);
    assert_eq!(approval.purpose(), ApprovalPurpose::SignIn);
    assert_eq!(approval.authenticated_at(), Some(time(1001)));
    assert_eq!(approval.expires_at(), time(1300));
    assert_eq!(json!(approval.result_id()), signed["jti"]);
    assert_eq!(format!("{approval:?}"), "VerifiedApproval { .. }");
}

#[tokio::test]
async fn the_same_google_account_has_distinct_subjects_and_crossed_results_are_refused() {
    let mut fixture = Fixture::new();
    let mut home = fixture.home_approval(ApprovalPurpose::SignIn);
    let mut club = fixture
        .club
        .host
        .start(
            ApprovalPurpose::SignIn,
            &fixture.browser,
            &fixture.tab,
            time(1000),
            None,
        )
        .unwrap();
    assert_eq!(fixture.home.private_address, fixture.club.private_address);
    fixture.broker.register(club.request());
    fixture.home_result(&home);
    fixture
        .broker
        .provider_return(club.request().id(), ProviderEvidence::Google);
    fixture.broker.confirm(club.request().id(), time(1002));

    assert!(matches!(
        fixture.club.host.poll(&home, time(1003)),
        Err(ApprovalError::RequestMismatch)
    ));
    let club_poll = club_poll_for(home.request().id());
    assert!(matches!(
        fixture
            .broker
            .poll(Url::parse(ENDPOINT).unwrap(), &club_poll, time(1003)),
        PollReply::Denied
    ));
    let crossed = poll(&fixture.home.host, &mut fixture.broker, &home)
        .await
        .unwrap();
    assert!(matches!(
        fixture.club.host.finish(
            &mut club,
            crossed,
            &fixture.browser,
            &fixture.tab,
            time(1004)
        ),
        Err(ApprovalError::Unverified(error)) if error.kind() == &ErrorKind::InvalidAudience
    ));

    for (host, pending, subject) in [
        (&fixture.club.host, &mut club, CLUB_SUBJECT),
        (&fixture.home.host, &mut home, HOME_SUBJECT),
    ] {
        let own = poll(host, &mut fixture.broker, pending).await.unwrap();
        let verified = host
            .finish(pending, own, &fixture.browser, &fixture.tab, time(1004))
            .unwrap();
        assert_eq!(
            verified.subject(),
            PairwiseSubject(Uuid::from_u128(subject))
        );
    }
}

#[tokio::test]
async fn same_browser_tabs_finish_independently_and_only_with_their_own_proofs() {
    let mut fixture = Fixture::new();
    let mut first = fixture.home_approval(ApprovalPurpose::Join);
    let second_tab = TabProof::from_bytes([6; 32]);
    let unrelated_browser = BrowserProof::from_bytes([7; 32]);
    let host = &fixture.home.host;
    let mut second = host
        .start(
            ApprovalPurpose::SignIn,
            &fixture.browser,
            &second_tab,
            time(1000),
            None,
        )
        .unwrap();
    fixture.broker.register(second.request());
    for pending in [&first, &second] {
        let id = pending.request().id();
        fixture.broker.provider_return(id, ProviderEvidence::GitHub);
        fixture.broker.confirm(id, time(1002));
    }

    for (browser, tab) in [
        (&fixture.browser, &fixture.tab),
        (&unrelated_browser, &second_tab),
    ] {
        let result = poll(host, &mut fixture.broker, &second).await.unwrap();
        assert!(matches!(
            host.finish(&mut second, result, browser, tab, time(1004)),
            Err(ApprovalError::BrowserMismatch)
        ));
    }

    for (pending, tab, purpose) in [
        (&mut second, &second_tab, ApprovalPurpose::SignIn),
        (&mut first, &fixture.tab, ApprovalPurpose::Join),
    ] {
        let result = poll(host, &mut fixture.broker, pending).await.unwrap();
        let approved = host
            .finish(pending, result, &fixture.browser, tab, time(1004))
            .unwrap();
        assert_eq!(approved.purpose(), purpose);
        assert_eq!(
            approved.subject(),
            PairwiseSubject(Uuid::from_u128(GITHUB_SUBJECT))
        );
        assert_eq!(
            approved.authenticated_at(),
            None,
            "OAuth return is not a fresh auth time"
        );
    }
}

#[tokio::test]
async fn a_signed_result_cannot_substitute_request_nonce_origin_or_purpose() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let different_request = fixture
        .home_approval(ApprovalPurpose::SignIn)
        .request()
        .id();
    let payload = fixture.home_result(&pending);
    let host = &fixture.home.host;
    for (claim, wrong) in [
        ("request_id", json!(different_request)),
        ("nonce", json!(Uuid::from_u128(42))),
        ("origin", json!("https://home.invalid:8443")),
        ("purpose", json!("join")),
        ("sub", json!(Uuid::nil())),
        ("jti", json!(Uuid::nil())),
    ] {
        let mut altered = payload.clone();
        altered[claim] = wrong;
        let result = delivered(host, &pending, fixture.broker.sign(&altered)).await;
        assert!(
            matches!(
                host.finish(
                    &mut pending,
                    result,
                    &fixture.browser,
                    &fixture.tab,
                    time(1004)
                ),
                Err(ApprovalError::RequestMismatch)
            ),
            "{claim}"
        );
    }
}

#[tokio::test]
async fn a_signed_result_requires_a_supported_provider() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let mut missing = fixture.home_result(&pending);
    let mut unsupported = missing.clone();
    unsupported["provider"] = json!("other");
    missing.as_object_mut().unwrap().remove("provider");
    let host = &fixture.home.host;
    for claims in [missing, unsupported] {
        let result = delivered(host, &pending, fixture.broker.sign(&claims)).await;
        assert!(matches!(
            host.finish(
                &mut pending,
                result,
                &fixture.browser,
                &fixture.tab,
                time(1004)
            ),
            Err(ApprovalError::Unverified(_))
        ));
    }
}

#[tokio::test]
async fn only_the_pinned_issuer_and_exact_signing_key_can_supply_a_result() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let payload = fixture.home_result(&pending);
    let host = &fixture.home.host;

    let mut other_issuer = payload.clone();
    other_issuer["iss"] = json!("https://other.invalid/");
    for token in [
        fixture.broker.sign(&other_issuer),
        fixture.broker.wrong_key(&payload),
    ] {
        let received = delivered(host, &pending, token).await;
        assert!(matches!(
            host.finish(
                &mut pending,
                received,
                &fixture.browser,
                &fixture.tab,
                time(1004)
            ),
            Err(ApprovalError::Unverified(_))
        ));
    }
    let unknown = delivered(host, &pending, fixture.broker.unknown_key(&payload)).await;
    assert!(matches!(
        host.finish(
            &mut pending,
            unknown,
            &fixture.browser,
            &fixture.tab,
            time(1004)
        ),
        Err(ApprovalError::UnknownKey)
    ));
    let wrong_type = delivered(host, &pending, fixture.broker.wrong_type(&payload)).await;
    assert!(matches!(
        host.finish(
            &mut pending,
            wrong_type,
            &fixture.browser,
            &fixture.tab,
            time(1004)
        ),
        Err(ApprovalError::Header)
    ));
}

#[tokio::test]
async fn results_cannot_extend_the_deadline_and_equality_is_expired() {
    let mut fixture = Fixture::new();
    let host = &fixture.home.host;
    let mut pending = host
        .start(
            ApprovalPurpose::Join,
            &fixture.browser,
            &fixture.tab,
            time(1000),
            Some(time(1010)),
        )
        .unwrap();
    assert_eq!(pending.request().expires_at(), time(1010));
    fixture.broker.register(pending.request());
    let payload = fixture.home_result(&pending);
    let host = &fixture.home.host;
    for (claim, wrong) in [
        ("iat", 999),
        ("iat", 1006),
        ("exp", 1005),
        ("exp", 1011),
        ("auth_time", 1003),
    ] {
        let mut altered = payload.clone();
        altered[claim] = json!(wrong);
        let result = delivered(host, &pending, fixture.broker.sign(&altered)).await;
        assert!(
            matches!(
                host.finish(
                    &mut pending,
                    result,
                    &fixture.browser,
                    &fixture.tab,
                    time(1005)
                ),
                Err(ApprovalError::Expired)
            ),
            "{claim} at {wrong}"
        );
    }
    let result = poll(host, &mut fixture.broker, &pending).await.unwrap();
    assert!(matches!(
        host.finish(
            &mut pending,
            result,
            &fixture.browser,
            &fixture.tab,
            time(1010)
        ),
        Err(ApprovalError::Expired)
    ));
    assert!(matches!(
        host.poll(&pending, time(1010)),
        Err(ApprovalError::Expired)
    ));
}

#[tokio::test]
async fn cancellation_while_a_poll_is_outbound_refuses_its_late_reply() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    fixture.home_result(&pending);
    let host = &fixture.home.host;
    let attempt = host.poll(&pending, time(1003)).unwrap();
    let result = attempt
        .retrieve_with(async |endpoint, assertion| {
            pending.cancel();
            Ok(fixture
                .broker
                .poll(endpoint, assertion.as_jwt(), time(1003)))
        })
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        host.finish(
            &mut pending,
            result,
            &fixture.browser,
            &fixture.tab,
            time(1004)
        ),
        Err(ApprovalError::Ended)
    ));
    assert!(matches!(
        host.poll(&pending, time(1004)),
        Err(ApprovalError::Ended)
    ));
}

#[tokio::test]
async fn poll_retries_use_new_client_assertions_but_return_the_same_approval_once() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    fixture.home_result(&pending);
    let host = &fixture.home.host;
    let result = host
        .poll(&pending, time(1003))
        .unwrap()
        .retrieve_with(async |endpoint, assertion| {
            let reply = fixture
                .broker
                .poll(endpoint.clone(), assertion.as_jwt(), time(1003));
            assert!(matches!(
                fixture
                    .broker
                    .poll(endpoint, assertion.as_jwt(), time(1003)),
                PollReply::Denied
            ));
            Ok(reply)
        })
        .await
        .unwrap()
        .unwrap();
    let again = poll(host, &mut fixture.broker, &pending).await.unwrap();
    // Retrying fetches the same signed result, not a new result ID or deadline.
    assert_eq!(result.0, again.0);
    let verified = host
        .finish(
            &mut pending,
            result,
            &fixture.browser,
            &fixture.tab,
            time(1004),
        )
        .unwrap();
    assert_eq!(verified.request_id(), pending.request().id());
    assert!(matches!(
        host.finish(
            &mut pending,
            again,
            &fixture.browser,
            &fixture.tab,
            time(1004)
        ),
        Err(ApprovalError::Ended)
    ));
}

#[tokio::test(start_paused = true)]
async fn a_stalled_transport_does_not_extend_or_consume_the_operation() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    fixture.home_result(&pending);
    let host = &fixture.home.host;
    let clock = tokio::time::Instant::now();
    let timed_out = host
        .poll(&pending, time(1003))
        .unwrap()
        .retrieve_with(async |_, _| std::future::pending().await)
        .await;
    assert!(matches!(timed_out, Err(ApprovalError::Timeout(_))));
    assert_eq!(clock.elapsed(), Duration::from_secs(5));

    let unavailable = host
        .poll(&pending, time(1008))
        .unwrap()
        .retrieve_with(async |_, _| {
            Err(PollTransportError::UnexpectedStatus(
                http::StatusCode::SERVICE_UNAVAILABLE,
            ))
        })
        .await;
    assert!(matches!(unavailable, Err(ApprovalError::Transport(_))));

    let retry = host
        .poll(&pending, time(1008))
        .unwrap()
        .retrieve_with(async |endpoint, assertion| {
            Ok(fixture
                .broker
                .poll(endpoint, assertion.as_jwt(), time(1008)))
        })
        .await
        .unwrap()
        .unwrap();
    let confirmed = host
        .finish(
            &mut pending,
            retry,
            &fixture.browser,
            &fixture.tab,
            time(1009),
        )
        .unwrap();
    assert_eq!(confirmed.expires_at(), time(1300));
}

#[tokio::test]
async fn broker_denial_does_not_produce_approval_evidence() {
    let mut fixture = Fixture::new();
    let pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let refused = fixture
        .home
        .host
        .poll(&pending, time(1003))
        .unwrap()
        .retrieve_with(async |_, _| Ok(PollReply::Denied))
        .await;
    assert!(matches!(refused, Err(ApprovalError::BrokerDenied)));
}

#[test]
fn no_operation_starts_after_its_parent_deadline() {
    let fixture = Fixture::new();
    let pending = fixture.home.host.start(
        ApprovalPurpose::Join,
        &fixture.browser,
        &fixture.tab,
        time(1000),
        Some(time(1000)),
    );
    assert!(matches!(pending, Err(ApprovalError::Expired)));
}

#[test]
fn an_approval_origin_must_be_the_exact_https_hostname_and_port() {
    assert_eq!(
        WorkshopOrigin::parse("https://home.invalid:8443")
            .unwrap()
            .as_str(),
        "https://home.invalid:8443"
    );
    for invalid in [
        "http://home.invalid",
        "https://192.168.1.40",
        "https://[::1]",
        "https://host.localhost",
        "https://home.invalid/",
        "https://home.invalid:443",
        "https://someone@home.invalid",
    ] {
        assert_eq!(
            WorkshopOrigin::parse(invalid),
            Err(TrustError::WorkshopOrigin),
            "{invalid}"
        );
    }
}

#[test]
fn no_local_proofs_are_sent_outbound_or_printed() {
    let mut fixture = Fixture::new();
    let pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let wire = serde_json::to_value(pending.request()).unwrap();
    let keys: std::collections::BTreeSet<_> = wire
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        std::collections::BTreeSet::from([
            "expires_at",
            "installation",
            "nonce",
            "origin",
            "purpose",
            "request_id"
        ])
    );
    assert_eq!(format!("{:?}", fixture.browser), "BrowserProof { .. }");
    assert_eq!(format!("{:?}", fixture.tab), "TabProof { .. }");
    assert_eq!(format!("{pending:?}"), "PendingApproval { .. }");
    let assertion = fixture
        .home
        .host
        .poll(&pending, time(1003))
        .unwrap()
        .assertion;
    assert_eq!(format!("{assertion:?}"), "PollAssertion { .. }");
}

#[tokio::test]
async fn a_refusal_does_not_print_untrusted_claim_values() {
    const CLAIM_VALUE: &str = "fixture-value-not-for-logs";
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let mut payload = fixture.home_result(&pending);
    payload["purpose"] = json!(CLAIM_VALUE);
    let host = &fixture.home.host;
    let result = delivered(host, &pending, fixture.broker.sign(&payload)).await;
    let refused = host
        .finish(
            &mut pending,
            result,
            &fixture.browser,
            &fixture.tab,
            time(1004),
        )
        .unwrap_err();
    assert!(matches!(
        &refused,
        ApprovalError::Unverified(error) if matches!(error.kind(), ErrorKind::Json(_))
    ));
    assert!(!format!("{refused:?}").contains(CLAIM_VALUE));
}
