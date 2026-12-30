use super::*;

#[tokio::test]
async fn enrolling_from_a_signed_in_browser_does_not_replace_its_session() {
    let world = Fixture::with_invite().await;
    world.invite(OTHER_INVITE).await;
    let mut first = world.signup(EnrollmentPurpose::Join, INVITE).await.unwrap();
    let result = world.result(&first);
    let a = register(&world.stage(&mut first, &result), &world.host.public_url, 6);
    let existing = world.complete(&mut first, &a).await.unwrap();
    let headers = cookie(&existing.into_set_cookie());
    let before = checked_session(&world.host, &headers)
        .await
        .unwrap()
        .unwrap();
    let mut second = world
        .signup(EnrollmentPurpose::Join, OTHER_INVITE)
        .await
        .unwrap();
    let result = world.signed(
        second.request(),
        ApprovalPurpose::Join,
        Uuid::from_u128(202),
        ResultId(Uuid::from_u128(302)),
    );
    let b = register(
        &world.stage(&mut second, &result),
        &world.host.public_url,
        7,
    );
    assert!(matches!(
        second
            .complete(&world.host, &b, &world.browser, &world.tab, &headers)
            .await,
        Err(EnrollmentError::AlreadySignedIn)
    ));
    let original = before.profile_id;
    assert_eq!(
        checked_session(&world.host, &headers).await.unwrap(),
        Some(before)
    );
    assert_eq!(world.counts().await, (2, 1, 1, 1));
    assert!(world.has_code(OTHER_INVITE).await);

    // The row can outlive its grant. Only an admitted session blocks enrollment.
    let revise = Query::update()
        .table("profiles")
        .value("access_version", 1_i64)
        .and_where(Expr::col("id").eq(original))
        .take();
    query_pool!(&world.host.pool, revise, query_with, execute).unwrap();
    assert_eq!(checked_session(&world.host, &headers).await.unwrap(), None);
    let joined = second
        .complete(&world.host, &b, &world.browser, &world.tab, &headers)
        .await
        .unwrap();
    let current = cookie(&joined.into_set_cookie());
    let after = checked_session(&world.host, &current)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(after.profile_id, original);
    assert!(!world.has_code(OTHER_INVITE).await);
}

#[tokio::test]
async fn a_failure_writing_the_receipt_rolls_back_every_signup_write_and_allows_retry() {
    let world = Fixture::empty().await;
    let mut setup = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let result = world.result(&setup);
    let passkey = register(&world.stage(&mut setup, &result), &world.host.public_url, 6);
    world.break_outcome_store(true).await;
    assert!(matches!(
        world.complete(&mut setup, &passkey).await,
        Err(EnrollmentError::Database(_))
    ));
    world.break_outcome_store(false).await;
    assert_eq!(world.state(&setup).await, ("pending".into(), None));
    assert_eq!(world.counts().await, (0, 0, 0, 0));
    assert!(world.has_code(SETUP).await);
    let receipt = world.complete(&mut setup, &passkey).await.unwrap();
    assert_eq!(receipt.acknowledgement(), (setup.request().id(), RESULT));
    assert_eq!(world.counts().await, (1, 1, 1, 1));
}

#[tokio::test]
async fn a_result_id_cannot_be_spent_twice_even_if_resigned_for_a_new_request() {
    let world = Fixture::with_invite().await;
    world.invite(OTHER_INVITE).await;
    let mut first = world.signup(EnrollmentPurpose::Join, INVITE).await.unwrap();
    let result = world.result(&first);
    let a = register(&world.stage(&mut first, &result), &world.host.public_url, 6);
    let completed = world.complete(&mut first, &a).await.unwrap();
    assert_eq!(completed.acknowledgement(), (first.request().id(), RESULT));

    let mut second = world
        .signup(EnrollmentPurpose::Join, OTHER_INVITE)
        .await
        .unwrap();
    let result = world.signed(
        second.request(),
        ApprovalPurpose::Join,
        Uuid::from_u128(202),
        RESULT,
    );
    let b = register(
        &world.stage(&mut second, &result),
        &world.host.public_url,
        7,
    );
    assert!(matches!(
        world.complete(&mut second, &b).await,
        Err(EnrollmentError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(world.state(&second).await, ("pending".into(), None));
    assert_eq!(world.counts().await, (2, 1, 1, 1));
    assert!(world.has_code(OTHER_INVITE).await);
}
