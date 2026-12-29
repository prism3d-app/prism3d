use std::collections::BTreeMap;

use jsonwebtoken::{DecodingKey, EncodingKey};

use super::broker::{ENDPOINT, ISSUER};
use super::*;

#[test]
fn broker_endpoints_must_share_the_pinned_https_origin() {
    let issuer = Url::parse(ISSUER).unwrap();
    for invalid in [
        "https://elsewhere.invalid/approvals/poll",
        "http://identity.invalid/approvals/poll",
        "https://identity.invalid/approvals/poll?next=other",
        "https://identity.invalid/approvals/poll#fragment",
        "https://someone@identity.invalid/approvals/poll",
    ] {
        let endpoint = Url::parse(invalid).unwrap();
        assert!(matches!(
            BrokerTrust::new(issuer.clone(), endpoint, BTreeMap::new()),
            Err(TrustError::BrokerEndpoints)
        ));
    }
}

#[test]
fn broker_requires_pinned_asymmetric_keys_and_installations_cannot_use_shared_secrets() {
    let issuer = Url::parse(ISSUER).unwrap();
    let endpoint = Url::parse(ENDPOINT).unwrap();
    let unlike = DecodingKey::from_secret(b"test only").unwrap();
    for keys in [
        BTreeMap::new(),
        BTreeMap::from([("identity-key".to_owned(), unlike)]),
    ] {
        assert!(matches!(
            BrokerTrust::new(issuer.clone(), endpoint.clone(), keys),
            Err(TrustError::BrokerKeys)
        ));
    }
    let symmetric = EncodingKey::from_secret(b"test only").unwrap();
    assert!(matches!(
        InstallationKey::new("installation".to_owned(), symmetric),
        Err(TrustError::InstallationKey)
    ));
}

#[tokio::test]
async fn oversized_result_is_refused_before_parsing() {
    let mut fixture = Fixture::new();
    let mut pending = fixture.home_approval(ApprovalPurpose::SignIn);
    let host = &fixture.home.host;
    let reply = delivered(host, &pending, "a".repeat(4097)).await;
    let refused = host.finish(
        &mut pending,
        reply,
        &fixture.browser,
        &fixture.tab,
        time(1004),
    );
    assert!(matches!(refused, Err(ApprovalError::Header)));
}
