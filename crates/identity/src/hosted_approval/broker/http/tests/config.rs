use super::*;
use crate::hosted_approval::broker::http::{BrokerHttpError, ProviderClient};

#[tokio::test]
async fn the_default_router_polls_without_contacting_an_upstream_provider() {
    let fixture = Fixture::new().await;
    let listener = tls::Loopback::bind().await;
    let endpoint = url(listener.address);
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .create_if_missing(true)
            .filename(fixture.dir.path().join("default.db")),
    )
    .await
    .unwrap();
    let store = BrokerStore::open(pool.clone()).await.unwrap();
    let signer = ApprovalSigner::new(endpoint, "result".into(), keys(4).0).unwrap();
    let broker = BrokerHttp::new(
        store,
        signer,
        vec![registration(2, HOME_ORIGIN)],
        ProviderClient::new("unused-google-id".into(), "not-a-secret".into()),
        ProviderClient::new("unused-github-id".into(), "not-a-secret".into()),
        || time(NOW),
    )
    .unwrap();
    let server = listener.serve(broker.router());
    let running = Running {
        server,
        broker,
        pool,
    };
    let op = running.begin(2, HOME_ORIGIN, 1300).await;
    assert!(op.poll(&running.server.client()).await.unwrap().is_none());
    assert_eq!(running.broker.poll_endpoint().path(), "/approvals/poll");
}

#[test]
fn an_installation_needs_its_own_verified_id_and_asymmetric_keys() {
    let valid = || BTreeMap::from([(KID.into(), keys(2).1)]);
    for result in [
        InstallationRegistration::new(workshop(0, HOME_ORIGIN), valid()),
        InstallationRegistration::new(workshop(2, HOME_ORIGIN), BTreeMap::new()),
        InstallationRegistration::new(
            workshop(2, HOME_ORIGIN),
            BTreeMap::from([(
                KID.into(),
                jsonwebtoken::DecodingKey::from_secret(&[7; 32]).unwrap(),
            )]),
        ),
    ] {
        assert!(matches!(result, Err(BrokerHttpError::Registration)));
    }
}
