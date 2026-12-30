use super::*;
use crate::sign_in::pairing::REQUEST_TIME;

#[tokio::test]
async fn malformed_selectors_and_other_code_families_are_unavailable() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let start = site
        .start(&requester(1, 2), Purpose::Session)
        .await
        .unwrap();
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    for invalid in [
        start.code.replace('-', "/"),
        format!("{}{}", " ".repeat(40), start.code),
        crate::profiles::new_code(),
        "0000-0000".into(),
    ] {
        assert!(matches!(
            personal.review(&invalid).await,
            Err(Error::Unavailable)
        ));
    }
    personal.review(&start.code).await.unwrap();
}

async fn expire_limits(world: &Workshop) {
    let update = Query::update()
        .table("browser_pairing_limits")
        .value("expires_at", DateTime::<Utc>::UNIX_EPOCH)
        .take();
    query_pool!(&world.host.pool, update, query_with, execute).unwrap();
}

#[tokio::test]
async fn expiry_ends_review_and_both_sides_of_a_request_and_the_next_start_prunes_it() {
    let created = "2035-01-02T03:04:05.123456Z".parse().unwrap();
    REQUEST_TIME
        .scope(std::cell::Cell::new(created), check_expiry(created))
        .await;
}

async fn check_expiry(created: DateTime<Utc>) {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let deadline = created + Duration::minutes(5);
    assert_eq!(start.expires_at, deadline);
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    let (mut key, key_id) = approving_key(&world).await;
    REQUEST_TIME.with(|time| time.set(deadline - Duration::microseconds(1)));
    let review = personal.review(&start.code).await.unwrap();
    assert_eq!(review.expires_at(), deadline);
    let assertion = sign(&mut key, &review);
    REQUEST_TIME.with(|time| time.set(deadline));
    assert!(matches!(
        personal.review(&start.code).await,
        Err(Error::Unavailable)
    ));
    assert!(matches!(
        personal.approve(review, assertion).await,
        Err(Error::Unavailable)
    ));
    // Even the successful WebAuthn counter update must roll back on expiry.
    let select = Query::select()
        .expr(Expr::col("last_used_at").is_null())
        .from("passkeys")
        .and_where(Expr::col("id").eq(key_id))
        .take();
    let untouched: bool =
        query_pool!(&world.host.pool, select, query_scalar_with, fetch_one).unwrap();
    assert!(untouched);
    assert!(matches!(
        site.status(&device, start.id, Purpose::Session).await,
        Err(Error::Unavailable)
    ));
    assert!(matches!(
        site.cancel(&device, start.id, Purpose::Session).await,
        Err(Error::Unavailable)
    ));
    let new = site.start(&device, Purpose::Session).await.unwrap();
    let select = Query::select().column("id").from("browser_pairings").take();
    let ids: Vec<Uuid> =
        query_pool!(&world.host.pool, select, query_scalar_with, fetch_all).unwrap();
    assert_eq!(ids, [new.id]);
}

#[tokio::test]
async fn a_new_tab_or_cancel_does_not_reset_the_browser_start_budget() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    for tab in 1..=5 {
        let device = requester(1, tab);
        let request = site.start(&device, Purpose::Session).await.unwrap();
        site.cancel(&device, request.id, Purpose::Session)
            .await
            .unwrap();
    }
    assert!(matches!(
        site.start(&requester(1, 6), Purpose::Passkey).await,
        Err(Error::Limited)
    ));
    site.start(&requester(2, 6), Purpose::Passkey)
        .await
        .unwrap();
    expire_limits(&world).await;
    site.start(&requester(1, 6), Purpose::Passkey)
        .await
        .unwrap();
}

#[tokio::test]
async fn rotating_requesters_cannot_exceed_the_workshop_start_limit() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    for browser in 1..60 {
        site.start(&requester(browser, 0), Purpose::Session)
            .await
            .unwrap();
    }
    let first = requester(60, 1);
    let second = requester(61, 2);
    let (a, b) = tokio::join!(
        site.start(&first, Purpose::Session),
        site.start(&second, Purpose::Passkey)
    );
    assert!(matches!(
        (a, b),
        (Ok(_), Err(Error::Limited)) | (Err(Error::Limited), Ok(_))
    ));
}

#[tokio::test]
async fn invalid_comparisons_spend_the_profile_budget_across_personal_sessions() {
    let world = Workshop::start().await;
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let first = Pairing::new(&world.host, &owner).unwrap();
    let second = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let second = Pairing::new(&world.host, &second).unwrap();
    for _ in 0..10 {
        assert!(matches!(
            first.review(&crate::profiles::new_code()).await,
            Err(Error::Unavailable)
        ));
    }
    assert!(matches!(
        second.review("xxxx-yyyy").await,
        Err(Error::Limited)
    ));
}

#[tokio::test]
async fn request_budgets_leave_cancellation_available() {
    let world = Workshop::start().await;
    let guest = headers(None);
    let site = Pairing::new(&world.host, &guest).unwrap();
    let device = requester(1, 2);
    let start = site.start(&device, Purpose::Session).await.unwrap();
    let owner = headers(Some(&world.issue(Mode::Personal, Duration::zero()).await));
    let personal = Pairing::new(&world.host, &owner).unwrap();
    for _ in 0..5 {
        personal.review(&start.code).await.unwrap();
    }
    // Even a refusal at the challenge limit must spend the profile's
    // lookup budget. A different code can't bypass that budget.
    for _ in 0..5 {
        assert!(matches!(
            personal.review(&start.code).await,
            Err(Error::Limited)
        ));
    }
    assert!(matches!(
        personal.review("0000-0000").await,
        Err(Error::Limited)
    ));
    for _ in 0..90 {
        assert_eq!(
            site.status(&device, start.id, Purpose::Session)
                .await
                .unwrap(),
            State::Pending
        );
    }
    assert!(matches!(
        site.status(&device, start.id, Purpose::Session).await,
        Err(Error::Limited)
    ));
    site.cancel(&device, start.id, Purpose::Session)
        .await
        .unwrap();
    expire_limits(&world).await;
    assert_eq!(
        site.status(&device, start.id, Purpose::Session)
            .await
            .unwrap(),
        State::Cancelled
    );
}
