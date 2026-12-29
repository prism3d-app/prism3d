use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

use super::super::tests::broker::keys;
use super::super::{
    BrokerTrust, BrowserProof, HostedApprovals, InstallationKey, PendingApproval, PollReply,
    TabProof,
};
use super::*;

const ISSUER: &str = "https://identity.invalid/";

fn time(seconds: u64) -> ServerTime {
    ServerTime::from_unix_seconds(seconds)
}

struct Database {
    _directory: tempfile::TempDir,
    path: PathBuf,
}

impl Database {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("broker.sqlite");
        Self {
            _directory: directory,
            path,
        }
    }

    async fn pool(&self) -> SqlitePool {
        let options = SqliteConnectOptions::new()
            .filename(&self.path)
            .create_if_missing(true)
            .busy_timeout(Duration::from_secs(5));
        SqlitePoolOptions::new()
            .max_connections(3)
            .connect_with(options)
            .await
            .unwrap()
    }

    async fn open(&self) -> BrokerStore {
        BrokerStore::open(self.pool().await).await.unwrap()
    }

    async fn restart(&self, store: BrokerStore) -> BrokerStore {
        store.pool.close().await;
        drop(store);
        self.open().await
    }
}

struct Workshop {
    home: RegisteredWorkshop,
    host: HostedApprovals,
    pending: PendingApproval,
    browser: BrowserProof,
    tab: TabProof,
}

impl Workshop {
    fn new(id: u8, name: &str) -> Self {
        let installation = InstallationId::from_uuid(Uuid::from_u128(u128::from(id)));
        let origin = WorkshopOrigin::parse(&format!("https://{name}.invalid")).unwrap();
        let home = RegisteredWorkshop::verified(installation, origin.clone());
        let endpoint = Url::parse(ISSUER).unwrap();
        let host = HostedApprovals::new(
            installation,
            origin,
            InstallationKey::new(name.to_string(), keys(id).0).unwrap(),
            BrokerTrust::new(
                endpoint.clone(),
                endpoint.join("approvals/poll").unwrap(),
                BTreeMap::from([("broker".to_owned(), keys(1).1)]),
            )
            .unwrap(),
        );
        let (browser, tab) = (
            BrowserProof::from_bytes([2; 32]),
            TabProof::from_bytes([3; 32]),
        );
        let pending = host
            .start(ApprovalPurpose::SignIn, &browser, &tab, time(1000), None)
            .unwrap();
        Self {
            home,
            host,
            pending,
            browser,
            tab,
        }
    }

    fn id(&self) -> RequestId {
        self.pending.request().id()
    }

    async fn register(&self, store: &BrokerStore) {
        store
            .register(&self.home, self.pending.request(), || time(1001))
            .await
            .unwrap();
    }

    fn confirmation(&self, subject: u128) -> ConfirmedIdentity<'_> {
        ConfirmedIdentity::verified(
            &self.home,
            self.id(),
            PairwiseSubject::from_uuid(Uuid::from_u128(subject)),
            super::super::HostedProvider::Google,
            Some(time(1001)),
        )
    }

    fn attempt(&self, action: BrokerAction, assertion: u128) -> BrokerAttempt<'_> {
        BrokerAttempt::verified(
            &self.home,
            self.id(),
            action,
            Uuid::from_u128(assertion),
            time(1030),
        )
    }

    async fn verify(&mut self, assertion: BrokerAssertion) -> super::super::VerifiedApproval {
        let retrieved = self
            .host
            .poll(&self.pending, time(1004))
            .unwrap()
            .retrieve_with(async |_, _| Ok(PollReply::Approved(assertion.0)))
            .await
            .unwrap()
            .unwrap();
        self.host
            .finish(
                &mut self.pending,
                retrieved,
                &self.browser,
                &self.tab,
                time(1005),
            )
            .unwrap()
    }
}

fn signer() -> ApprovalSigner {
    ApprovalSigner::new(Url::parse(ISSUER).unwrap(), "broker".to_string(), keys(1).0).unwrap()
}

#[test]
fn the_broker_signer_rejects_untrusted_configuration_and_redacts_key_material() {
    for (issuer, label, key) in [
        ("http://identity.invalid/", "broker", keys(1).0),
        (ISSUER, "not/a/key-id", keys(1).0),
        (
            ISSUER,
            "broker",
            EncodingKey::from_secret(b"fixture only").unwrap(),
        ),
    ] {
        assert!(matches!(
            ApprovalSigner::new(Url::parse(issuer).unwrap(), label.to_owned(), key),
            Err(BrokerStoreError::InvalidSigner)
        ));
    }
    assert_eq!(format!("{:?}", signer()), "ApprovalSigner { .. }");
}

async fn approval(store: &BrokerStore, workshop: &Workshop, assertion_id: u128) -> BrokerAssertion {
    match store
        .act(workshop.attempt(BrokerAction::Poll, assertion_id), || {
            time(1004)
        })
        .await
        .unwrap()
    {
        BrokerOutcome::Approved(assertion) => assertion,
        other => panic!("expected the signed approval, got {other:?}"),
    }
}

#[tokio::test]
async fn pending_and_confirmed_results_survive_restart_without_crossing_installations() {
    let db = Database::new();
    let mut store = db.open().await;
    let mut home = Workshop::new(2, "home");
    let club = Workshop::new(3, "club");
    home.register(&store).await;
    club.register(&store).await;
    store = db.restart(store).await;
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 11), || time(1002))
            .await,
        Ok(BrokerOutcome::Pending)
    ));
    let id = store
        .confirm(home.confirmation(19), &signer(), || time(1003))
        .await
        .unwrap();
    let first = approval(&store, &home, 12).await;
    store = db.restart(store).await;
    let wrong = BrokerAttempt::verified(
        &club.home,
        home.id(),
        BrokerAction::Poll,
        Uuid::from_u128(13),
        time(1030),
    );
    assert!(matches!(
        store.act(wrong, || time(1004)).await,
        Err(BrokerStoreError::Unavailable)
    ));
    assert!(matches!(
        store
            .act(club.attempt(BrokerAction::Poll, 12), || time(1004))
            .await,
        Ok(BrokerOutcome::Pending)
    ));
    let again = approval(&store, &home, 13).await;
    assert_eq!(
        again.as_jwt(),
        first.as_jwt(),
        "a restart must not sign a second result"
    );
    assert_eq!(format!("{again:?}"), "BrokerAssertion { .. }");
    let request_id = home.id();
    let evidence = home.verify(again).await;
    assert_eq!(evidence.result_id(), id);
    assert_eq!(evidence.request_id(), request_id);
    assert_eq!(
        evidence.subject(),
        PairwiseSubject::from_uuid(Uuid::from_u128(19))
    );
    assert_eq!(evidence.expires_at(), time(1300));
}

#[tokio::test]
async fn concurrent_confirmation_commits_only_one_result() {
    let db = Database::new();
    let store = db.open().await;
    let mut home = Workshop::new(2, "home");
    home.register(&store).await;
    let signer = signer();
    let first = store.confirm(home.confirmation(17), &signer, || time(1003));
    let second = store.confirm(home.confirmation(18), &signer, || time(1003));
    let (first, second) = tokio::join!(first, second);
    let (winning_id, winning_subject) = match (first, second) {
        (Ok(id), Err(BrokerStoreError::Unavailable)) => (id, 17),
        (Err(BrokerStoreError::Unavailable), Ok(id)) => (id, 18),
        _ => panic!("exactly one confirmation should win"),
    };
    let saved = approval(&store, &home, 13).await;
    let verified = home.verify(saved).await;
    assert_eq!(verified.result_id(), winning_id);
    assert_eq!(
        verified.subject(),
        PairwiseSubject::from_uuid(Uuid::from_u128(winning_subject))
    );
}

#[tokio::test]
async fn one_assertion_cannot_be_replayed_concurrently_or_after_restart() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    let poll = || store.act(home.attempt(BrokerAction::Poll, 20), || time(1004));
    let (a, b) = tokio::join!(poll(), poll());
    assert!(matches!(
        (a, b),
        (Ok(BrokerOutcome::Pending), Err(BrokerStoreError::Replay))
            | (Err(BrokerStoreError::Replay), Ok(BrokerOutcome::Pending))
    ));
    let store = db.restart(store).await;
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 20), || time(1005))
            .await,
        Err(BrokerStoreError::Replay)
    ));
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 21), || time(1005))
            .await,
        Ok(BrokerOutcome::Pending)
    ));
}

#[tokio::test]
async fn a_denied_poll_still_consumes_its_authenticated_assertion() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    let attempt = || home.attempt(BrokerAction::Poll, 15);
    assert!(matches!(
        store.act(attempt(), || time(1002)).await,
        Err(BrokerStoreError::Unavailable)
    ));
    home.register(&store).await;
    assert!(matches!(
        store.act(attempt(), || time(1003)).await,
        Err(BrokerStoreError::Replay)
    ));
}

#[tokio::test]
async fn an_acknowledged_result_never_reappears_and_only_exact_ack_can_retry() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    let result = store
        .confirm(home.confirmation(17), &signer(), || time(1002))
        .await
        .unwrap();
    let _received = approval(&store, &home, 11).await;
    let wrong = BrokerAction::Acknowledge(ResultId(Uuid::from_u128(27)));
    assert!(matches!(
        store.act(home.attempt(wrong, 12), || time(1004)).await,
        Err(BrokerStoreError::Unavailable)
    ));
    let ack = BrokerAction::Acknowledge(result);
    assert!(matches!(
        store.act(home.attempt(ack, 13), || time(1004)).await,
        Ok(BrokerOutcome::Acknowledged)
    ));
    let store = db.restart(store).await;
    for (action, assertion) in [
        (BrokerAction::Poll, 14),
        (BrokerAction::Cancel, 15),
        (wrong, 16),
    ] {
        assert!(matches!(
            store
                .act(home.attempt(action, assertion), || time(1005))
                .await,
            Err(BrokerStoreError::Unavailable)
        ));
    }
    assert!(matches!(
        store.act(home.attempt(ack, 17), || time(1005)).await,
        Ok(BrokerOutcome::Acknowledged)
    ));
}

#[tokio::test]
async fn cancellation_wins_or_loses_to_ack_as_one_terminal_transition() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    let result = store
        .confirm(home.confirmation(17), &signer(), || time(1002))
        .await
        .unwrap();
    let _received = approval(&store, &home, 11).await;
    let cancel = store.act(home.attempt(BrokerAction::Cancel, 12), || time(1004));
    let ack = store.act(home.attempt(BrokerAction::Acknowledge(result), 13), || {
        time(1004)
    });
    let retry = match tokio::join!(cancel, ack) {
        (Ok(BrokerOutcome::Cancelled), Err(BrokerStoreError::Unavailable)) => BrokerAction::Cancel,
        (Err(BrokerStoreError::Unavailable), Ok(BrokerOutcome::Acknowledged)) => {
            BrokerAction::Acknowledge(result)
        }
        other => panic!("exactly one terminal operation may win: {other:?}"),
    };
    let store = db.restart(store).await;
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 14), || time(1005))
            .await,
        Err(BrokerStoreError::Unavailable)
    ));
    let after = store.act(home.attempt(retry, 15), || time(1005)).await;
    assert!(matches!(
        (retry, after),
        (BrokerAction::Cancel, Ok(BrokerOutcome::Cancelled))
            | (
                BrokerAction::Acknowledge(_),
                Ok(BrokerOutcome::Acknowledged)
            )
    ));
}

#[tokio::test]
async fn the_broker_does_not_confirm_a_cancelled_request_even_after_restart() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Cancel, 20), || time(1003))
            .await,
        Ok(BrokerOutcome::Cancelled)
    ));
    let store = db.restart(store).await;
    assert!(matches!(
        store
            .confirm(home.confirmation(17), &signer(), || time(1004))
            .await,
        Err(BrokerStoreError::Unavailable)
    ));
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 21), || time(1004))
            .await,
        Err(BrokerStoreError::Unavailable)
    ));
}

#[tokio::test]
async fn retries_never_extend_the_request_and_deadline_equality_is_refused() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    store
        .register(&home.home, home.pending.request(), || time(1299))
        .await
        .unwrap();
    let result = store
        .confirm(home.confirmation(17), &signer(), || time(1299))
        .await
        .unwrap();
    let poll = BrokerAttempt::verified(
        &home.home,
        home.id(),
        BrokerAction::Poll,
        Uuid::from_u128(17),
        time(1310),
    );
    assert!(matches!(
        store.act(poll, || time(1300)).await,
        Err(BrokerStoreError::Unavailable)
    ));
    let ack = BrokerAttempt::verified(
        &home.home,
        home.id(),
        BrokerAction::Acknowledge(result),
        Uuid::from_u128(18),
        time(1310),
    );
    assert!(matches!(
        store.act(ack, || time(1300)).await,
        Err(BrokerStoreError::Unavailable)
    ));
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 16), || time(1030))
            .await,
        Err(BrokerStoreError::InvalidAssertion)
    ));
}

#[tokio::test]
async fn wrong_origin_cannot_register_or_look_up_an_approval() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    let wrong = RegisteredWorkshop::verified(
        home.home.installation,
        WorkshopOrigin::parse("https://home.invalid:8443").unwrap(),
    );
    assert!(matches!(
        store
            .register(&wrong, home.pending.request(), || time(1001))
            .await,
        Err(BrokerStoreError::Unavailable)
    ));
    home.register(&store).await;
    let poll = BrokerAttempt::verified(
        &wrong,
        home.id(),
        BrokerAction::Poll,
        Uuid::from_u128(12),
        time(1030),
    );
    assert!(matches!(
        store.act(poll, || time(1003)).await,
        Err(BrokerStoreError::Unavailable)
    ));
}

#[tokio::test]
async fn a_transient_database_cannot_masquerade_as_the_durable_store() {
    let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
    assert!(matches!(
        BrokerStore::open(pool).await,
        Err(BrokerStoreError::DatabaseOwner)
    ));
}

#[tokio::test]
async fn an_assertion_that_expires_while_waiting_for_the_writer_is_refused() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    let writer = store.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let seconds = AtomicU64::new(1029);
    let attempt = home.attempt(BrokerAction::Poll, 18);
    let mut poll = std::pin::pin!(store.act(attempt, || time(seconds.load(Ordering::Relaxed))));
    assert!(futures_util::poll!(&mut poll).is_pending());
    seconds.store(1030, Ordering::Relaxed);
    writer.rollback().await.unwrap();
    assert!(matches!(
        poll.await,
        Err(BrokerStoreError::InvalidAssertion)
    ));
}

#[tokio::test]
async fn a_signing_failure_leaves_the_request_pending_and_it_can_be_confirmed_later() {
    let db = Database::new();
    let store = db.open().await;
    let home = Workshop::new(2, "home");
    home.register(&store).await;
    let failed = ApprovalSigner::new(
        Url::parse(ISSUER).unwrap(),
        "broker".to_owned(),
        EncodingKey::from_ec_der(b"not a fixture key"),
    )
    .unwrap();
    assert!(matches!(
        store
            .confirm(home.confirmation(17), &failed, || time(1002))
            .await,
        Err(BrokerStoreError::Signing(_))
    ));
    let store = db.restart(store).await;
    assert!(matches!(
        store
            .act(home.attempt(BrokerAction::Poll, 12), || time(1003))
            .await,
        Ok(BrokerOutcome::Pending)
    ));
    let winner = store
        .confirm(home.confirmation(17), &signer(), || time(1003))
        .await
        .unwrap();
    let mut home = home;
    let assertion = approval(&store, &home, 13).await;
    assert_eq!(home.verify(assertion).await.result_id(), winner);
}

#[tokio::test]
async fn the_broker_refuses_an_existing_peer_schema() {
    let db = Database::new();
    let pool = db.pool().await;
    sqlx::query("create table people (name text not null)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("insert into people values ('local only')")
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        BrokerStore::open(pool.clone()).await,
        Err(BrokerStoreError::DatabaseOwner)
    ));
    let tables: Vec<String> =
        sqlx::query_scalar("select name from sqlite_schema where type = 'table'")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(tables, ["people"]);
    let saved: String = sqlx::query_scalar("select name from people")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(saved, "local only");
}
