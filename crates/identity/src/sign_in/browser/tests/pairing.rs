use super::*;
use crate::sign_in::pairing::{Error, Pairing, Purpose, Requester, Review, State};
use test_support::Authenticator;
use webauthn_rs::prelude::PublicKeyCredential;

mod http;
mod limits;
mod transactions;
mod unavailable;

fn headers(issued: Option<&Issued>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
    if let Some(session) = issued {
        let cookie = format!("prism3d_session={}", session.secret.to_cookie());
        headers.insert(header::COOKIE, cookie.parse().unwrap());
    }
    headers
}

fn requester(browser: u8, tab: u8) -> Requester {
    Requester::new([browser; 32], [tab; 32])
}

async fn approving_key(world: &Workshop) -> (Authenticator, Uuid) {
    let party = crate::sign_in::relying_party(&world.host).unwrap();
    let (options, registration) =
        crate::sign_in::registration_options(&party, PROFILE, "Fixture user", None).unwrap();
    let mut key = Authenticator::new(ORIGIN);
    let credential = serde_json::from_value(key.create(&options)).unwrap();
    let passkey = party
        .finish_passkey_registration(&credential, &registration)
        .unwrap();
    let mut tx = world.host.pool.begin().await.unwrap();
    let id = crate::sign_in::add_passkey(&mut tx, PROFILE, &passkey, "Approver")
        .await
        .unwrap();
    tx.commit().await.unwrap();
    (key, id)
}

fn sign(key: &mut Authenticator, review: &Review) -> PublicKeyCredential {
    serde_json::from_value(key.get(review.options().unwrap())).unwrap()
}

#[tokio::test]
async fn lookup_does_not_sign_in_and_approval_is_bound_to_the_exact_reviewing_session() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    assert_eq!(start.code.len(), 9);
    assert!(matches!(site.review(&start.code).await, Err(Error::Denied)));
    let person = world.issue(Mode::Personal, Duration::zero()).await;
    let owner = headers(Some(&person));
    let reviewer = Pairing::new(&world.host, &owner).unwrap();
    assert!(matches!(
        reviewer.start(&device, Purpose::Session).await,
        Err(Error::SignedIn)
    ));
    let (mut key, key_id) = approving_key(&world).await;
    let typed = start.code.to_lowercase().replace('-', " ");
    let review = reviewer.review(&typed).await.unwrap();
    assert!(review.code() == start.code);
    assert_eq!(review.origin(), ORIGIN);
    assert_eq!(review.purpose(), Purpose::Session);
    assert_eq!(
        review.expires_at().timestamp_micros(),
        start.expires_at.timestamp_micros()
    );
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Pending
    );

    let pending = reviewer.review(&typed).await.unwrap();
    let assertion = sign(&mut key, &review);
    reviewer.approve(review, assertion).await.unwrap();
    assert_eq!(key_usage(&world.host.pool, key_id).await, (2, true));
    assert!(matches!(
        reviewer.review(&start.code).await,
        Err(Error::Unavailable)
    ));
    assert!(matches!(
        reviewer.deny(&pending).await,
        Err(Error::Unavailable)
    ));
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Approved
    );

    let select = Query::select()
        .column("approver_id")
        .from("browser_pairings")
        .take();
    let approver: Uuid =
        query_pool!(&world.host.pool, select, query_scalar_with, fetch_one).unwrap();
    assert_eq!(approver, person.record.id);
    let sessions = Query::select().column("id").from("browser_sessions").take();
    let ids: Vec<Uuid> =
        query_pool!(&world.host.pool, sessions, query_scalar_with, fetch_all).unwrap();
    assert_eq!(ids.len(), 1, "approval itself must not issue a session");
    site.cancel(&device, start.id, Purpose::Session)
        .await
        .unwrap();
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Cancelled
    );
}

#[tokio::test]
async fn postgres_poll_waits_for_the_confirmation_key_before_locking_the_session() {
    let world = Workshop::start().await;
    let Pool::Postgres(pool) = &world.host.pool else {
        return; // SQLite reserves a single writer before checking authority.
    };
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let person = world.issue(Mode::Personal, Duration::zero()).await;
    let owner = headers(Some(&person));
    let reviewer = Pairing::new(&world.host, &owner).unwrap();
    let (mut key, confirmation) = approving_key(&world).await;
    assert_ne!(confirmation, PASSKEY);
    let review = reviewer.review(&start.code).await.unwrap();
    let assertion = sign(&mut key, &review);
    reviewer.approve(review, assertion).await.unwrap();

    // Returning sign-in holds the profile and K2, then replaces the old
    // session (established by K1). NOWAIT detects an inversion without
    // relying on the server's deadlock timeout or which transaction loses.
    let mut login = pool.begin().await.unwrap();
    let pid = sqlx::query_scalar(
        "select pg_backend_pid() from profiles p join passkeys k on k.profile_id=p.id
         where p.id=$1 and k.id=$2 for share of p for update of k",
    )
    .bind(PROFILE)
    .bind(confirmation)
    .fetch_one(&mut *login)
    .await
    .unwrap();
    let poll = site.status(&device, start.id, Purpose::Session);
    tokio::pin!(poll);
    tokio::select! {
        _ = &mut poll => panic!("poll did not wait for the confirmation passkey"),
        observed = crate::database::tests::wait_for_block(pool, pid) => observed.unwrap(),
    }
    sqlx::query("select id from browser_sessions where id=$1 for update nowait")
        .bind(person.record.id)
        .fetch_one(&mut *login)
        .await
        .expect("a waiting poll must not hold the original session");
    sqlx::query("update browser_sessions set revoked_at=clock_timestamp() where id=$1")
        .bind(person.record.id)
        .execute(&mut *login)
        .await
        .unwrap();
    login.commit().await.unwrap();
    assert!(matches!(poll.await, Err(Error::Unavailable)));
}

async fn key_usage(pool: &Pool, id: Uuid) -> (u64, bool) {
    let select = Query::select()
        .columns(["credential", "last_used_at"])
        .from("passkeys")
        .and_where(Expr::col("id").eq(id))
        .take();
    let (credential, used): (sqlx::types::Json<Value>, Option<DateTime<Utc>>) =
        query_pool!(pool, select, query_as_with, fetch_one).unwrap();
    (
        credential.0["cred"]["counter"].as_u64().unwrap(),
        used.is_some(),
    )
}

#[tokio::test]
async fn two_tabs_coexist_and_cannot_inspect_or_cancel_one_another() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let first = requester(1, 2);
    let next = requester(1, 3);
    let a = site.start(&first, Purpose::Passkey).await.unwrap();
    let b = site.start(&next, Purpose::Session).await.unwrap();
    assert_ne!(a.id, b.id);
    let other = requester(4, 2);
    for (device, purpose) in [
        (&next, Purpose::Passkey),
        (&other, Purpose::Passkey),
        (&first, Purpose::Session),
    ] {
        assert!(matches!(
            site.status(device, a.id, purpose).await,
            Err(Error::Unavailable)
        ));
        assert!(matches!(
            site.cancel(device, a.id, purpose).await,
            Err(Error::Unavailable)
        ));
    }
    site.cancel(&first, a.id, Purpose::Passkey).await.unwrap();
    assert!(matches!(
        site.cancel(&first, a.id, Purpose::Passkey).await,
        Err(Error::Unavailable)
    ));
    assert_eq!(
        site.status(&next, b.id, Purpose::Session).await.unwrap(),
        State::Pending
    );
}

#[tokio::test]
async fn request_scope_requires_the_initialized_local_workshop_and_verified_address() {
    let db = HostDatabase::start().await;
    let mut host = app_state(&db.pool);
    let mut guest = headers(None);
    let device = requester(1, 2);
    let site = Pairing::new(&host, &guest).unwrap();
    assert!(matches!(
        site.start(&device, Purpose::Session).await,
        Err(Error::Unavailable)
    ));
    save_person(&db.pool, PROFILE, PASSKEY).await;
    let start = site.start(&device, Purpose::Session).await.unwrap();
    host.session_key = [9; 32].into();
    let other = Pairing::new(&host, &guest).unwrap();
    assert!(matches!(
        other.status(&device, start.id, Purpose::Session).await,
        Err(Error::Unavailable)
    ));
    host.session_key = [7; 32].into();
    host.public_url = "https://other.example:443".into();
    assert!(matches!(Pairing::new(&host, &guest), Err(Error::Address)));
    guest.insert(header::ORIGIN, "https://other.example".parse().unwrap());
    let moved = Pairing::new(&host, &guest).unwrap();
    assert!(matches!(
        moved.cancel(&device, start.id, Purpose::Session).await,
        Err(Error::Unavailable)
    ));
    host.public_url = "http://other.example".into();
    assert!(matches!(Pairing::new(&host, &guest), Err(Error::Address)));
    host.public_url = "http://127.0.0.1".into();
    guest.insert(header::ORIGIN, host.public_url.parse().unwrap());
    assert!(matches!(Pairing::new(&host, &guest), Err(Error::Address)));
}

#[tokio::test]
async fn a_shared_session_or_an_assertion_for_another_review_cannot_approve() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(3, 4);
    let start = site.start(&device, Purpose::Passkey).await.unwrap();
    let shared = headers(Some(&world.issue(Mode::Shared, Duration::zero()).await));
    let shared = Pairing::new(&world.host, &shared).unwrap();
    assert!(matches!(
        shared.review(&start.code).await,
        Err(Error::Denied)
    ));
    let (mut key, _) = approving_key(&world).await;
    let stale = headers(Some(
        &world.issue(Mode::Personal, Duration::minutes(6)).await,
    ));
    let stale = Pairing::new(&world.host, &stale).unwrap();
    let review = stale.review(&start.code).await.unwrap();
    assert_eq!(review.purpose(), Purpose::Passkey);
    let wrong = stale.review(&start.code).await.unwrap();
    assert!(matches!(
        stale.approve(wrong, sign(&mut key, &review)).await,
        Err(Error::FreshProof)
    ));
    assert_eq!(
        site.status(&device, start.id, Purpose::Passkey)
            .await
            .unwrap(),
        State::Pending
    );
    let live = world.issue(Mode::Personal, Duration::zero()).await;
    let owner = headers(Some(&live));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let current = personal.review(&start.code).await.unwrap();
    assert!(matches!(personal.deny(&review).await, Err(Error::Denied)));
    let switched = stale.review(&start.code).await.unwrap();
    let assertion = sign(&mut key, &switched);
    assert!(matches!(
        personal.approve(switched, assertion).await,
        Err(Error::Denied)
    ));
    let mut tx = world.host.pool.begin().await.unwrap();
    let scope = installation_id(&world.host.session_key);
    assert!(
        browser_sessions::revoke(&mut tx, scope, PROFILE, live.record.id, Utc::now())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    let assertion = sign(&mut key, &current);
    assert!(matches!(
        personal.approve(current, assertion).await,
        Err(Error::Denied)
    ));
    stale.deny(&review).await.unwrap();
    assert_eq!(
        site.status(&device, start.id, Purpose::Passkey)
            .await
            .unwrap(),
        State::Denied
    );
}

#[tokio::test]
async fn only_a_current_passkey_offered_for_this_request_can_approve() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let first = personal.review(&start.code).await.unwrap();
    let (mut key, key_id) = approving_key(&world).await;
    let not_offered = sign(&mut key, &first);
    assert!(matches!(
        personal.approve(first, not_offered).await,
        Err(Error::FreshProof)
    ));
    let second = personal.review(&start.code).await.unwrap();
    let removed = sign(&mut key, &second);
    remove_key(&world.host.pool, key_id).await;
    assert!(matches!(
        personal.approve(second, removed).await,
        Err(Error::FreshProof)
    ));
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Pending
    );
}

async fn remove_key(pool: &Pool, key: Uuid) {
    let remove = Query::delete()
        .from_table("passkeys")
        .and_where(Expr::col("id").eq(key))
        .take();
    query_pool!(pool, remove, query_with, execute).unwrap();
}

#[tokio::test]
async fn a_grant_change_during_the_prompt_prevents_the_reviewed_approval() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let (mut key, _) = approving_key(&world).await;
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let review = personal.review(&start.code).await.unwrap();
    let assertion = sign(&mut key, &review);
    revise_grant(&world.host.pool).await;
    assert!(matches!(
        personal.approve(review, assertion).await,
        Err(Error::Denied)
    ));
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Pending
    );
}

async fn revise_grant(pool: &Pool) {
    let revise = Query::update()
        .table("profiles")
        .value("access_version", 1_i64)
        .and_where(Expr::col("id").eq(PROFILE))
        .take();
    query_pool!(pool, revise, query_with, execute).unwrap();
}

#[tokio::test]
async fn approval_cannot_follow_a_replacement_session_grant_or_credential() {
    for change in ["session", "grant", "credential", "approving key"] {
        let world = Workshop::start().await;
        let guest = headers(None);
        let site = Pairing::new(&world.host, &guest).unwrap();
        let device = requester(1, 2);
        let start = site.start(&device, Purpose::Passkey).await.unwrap();
        let (mut key, approving) = approving_key(&world).await;
        let person = world.issue(Mode::Personal, Duration::minutes(6)).await;
        let owner = headers(Some(&person));
        let personal = Pairing::new(&world.host, &owner).unwrap();
        let review = personal.review(&start.code).await.unwrap();
        let assertion = sign(&mut key, &review);
        personal.approve(review, assertion).await.unwrap();
        assert_eq!(
            site.status(&device, start.id, Purpose::Passkey)
                .await
                .unwrap(),
            State::Approved
        );
        let pool = &world.host.pool;
        match change {
            "session" => {
                let mut tx = pool.begin().await.unwrap();
                let scope = installation_id(&world.host.session_key);
                assert!(
                    browser_sessions::revoke(&mut tx, scope, PROFILE, person.record.id, Utc::now())
                        .await
                        .unwrap()
                );
                tx.commit().await.unwrap();
                world.issue(Mode::Personal, Duration::zero()).await;
            }
            "grant" => revise_grant(pool).await,
            "credential" => remove_key(pool, PASSKEY).await,
            _ => remove_key(pool, approving).await,
        }
        assert!(
            matches!(
                site.status(&device, start.id, Purpose::Passkey).await,
                Err(Error::Unavailable)
            ),
            "{change}"
        );
    }
}

#[tokio::test]
async fn concurrent_decisions_have_exactly_one_winner() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let (mut key, _) = approving_key(&world).await;
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let review = personal.review(&start.code).await.unwrap();
    let other = personal.review(&start.code).await.unwrap();
    let assertion = sign(&mut key, &review);
    let (approve, deny) = tokio::join!(personal.approve(review, assertion), personal.deny(&other));
    let expected = match (approve, deny) {
        (Ok(()), Err(Error::Unavailable)) => State::Approved,
        (Err(Error::Unavailable), Ok(())) => State::Denied,
        other => panic!("expected one committed decision, got {other:?}"),
    };
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        expected
    );
}
