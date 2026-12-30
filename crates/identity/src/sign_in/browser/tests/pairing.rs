use super::*;
use crate::sign_in::pairing::{Decision, Error, Pairing, Purpose, Requester, State};

mod limits;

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

#[tokio::test]
async fn lookup_does_not_sign_in_and_approval_is_bound_to_the_exact_reviewing_session() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    assert_eq!(start.code.len(), 9);
    assert!(start.expires_at <= Utc::now() + Duration::minutes(5));
    assert!(matches!(site.review(&start.code).await, Err(Error::Denied)));
    let person = world.issue(Mode::Personal, Duration::zero()).await;
    let owner = headers(Some(&person));
    let reviewer = Pairing::new(&world.host, &owner).unwrap();
    assert!(matches!(
        reviewer.start(&device, Purpose::Session).await,
        Err(Error::SignedIn)
    ));
    let typed = start.code.to_lowercase().replace('-', " ");
    let review = reviewer.review(&typed).await.unwrap();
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

    let second = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let other = Pairing::new(&world.host, &second).unwrap();
    assert!(matches!(
        other.decide(&review, Decision::Approve).await,
        Err(Error::Denied)
    ));
    reviewer.decide(&review, Decision::Approve).await.unwrap();
    assert!(matches!(
        reviewer.review(&start.code).await,
        Err(Error::Unavailable)
    ));
    assert!(matches!(
        reviewer.decide(&review, Decision::Deny).await,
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
    assert_eq!(ids.len(), 2, "approval itself must not issue a session");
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
async fn shared_stale_or_revoked_authority_cannot_approve_and_failed_proof_rolls_back() {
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
    let stale = headers(Some(
        &world.issue(Mode::Personal, Duration::minutes(6)).await,
    ));
    let stale = Pairing::new(&world.host, &stale).unwrap();
    let review = stale.review(&start.code).await.unwrap();
    assert_eq!(review.purpose(), Purpose::Passkey);
    assert!(matches!(
        stale.decide(&review, Decision::Approve).await,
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
    let mut tx = world.host.pool.begin().await.unwrap();
    let scope = installation_id(&world.host.session_key);
    assert!(
        browser_sessions::revoke(&mut tx, scope, PROFILE, live.record.id, Utc::now())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    assert!(matches!(
        personal.decide(&current, Decision::Approve).await,
        Err(Error::Denied)
    ));
    stale.decide(&review, Decision::Deny).await.unwrap();
    assert_eq!(
        site.status(&device, start.id, Purpose::Passkey)
            .await
            .unwrap(),
        State::Denied
    );
}

#[tokio::test]
async fn approval_cannot_follow_a_replacement_session_grant_or_credential() {
    for change in ["session", "grant", "credential"] {
        let world = Workshop::start().await;
        let guest = headers(None);
        let site = Pairing::new(&world.host, &guest).unwrap();
        let device = requester(1, 2);
        let start = site.start(&device, Purpose::Passkey).await.unwrap();
        let person = world.issue(Mode::Personal, Duration::zero()).await;
        let owner = headers(Some(&person));
        let personal = Pairing::new(&world.host, &owner).unwrap();
        let review = personal.review(&start.code).await.unwrap();
        personal.decide(&review, Decision::Approve).await.unwrap();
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
            "grant" => {
                let revise = Query::update()
                    .table("profiles")
                    .value("access_version", 1_i64)
                    .and_where(Expr::col("id").eq(PROFILE))
                    .take();
                query_pool!(pool, revise, query_with, execute).unwrap();
            }
            _ => {
                let remove = Query::delete()
                    .from_table("passkeys")
                    .and_where(Expr::col("id").eq(PASSKEY))
                    .take();
                query_pool!(pool, remove, query_with, execute).unwrap();
            }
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
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let review = personal.review(&start.code).await.unwrap();
    let (approve, deny) = tokio::join!(
        personal.decide(&review, Decision::Approve),
        personal.decide(&review, Decision::Deny)
    );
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
