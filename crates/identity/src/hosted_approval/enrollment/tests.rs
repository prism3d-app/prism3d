pub(in crate::hosted_approval) mod authenticator;
mod fixture;
mod outcomes;

use chrono::Duration;
use prism3d_host_db::{Transaction, query_pool, query_tx};
use sea_query::{Expr, ExprTrait, Query};

use super::*;
use crate::hosted_approval::ResultId;
use crate::hosted_approval::tests::wait_for_block;
use crate::sign_in::{Target, authorize, checked_session, stored_passkey};
use authenticator::register;
use fixture::{ADMIN, Fixture, INVITE, NAME, OTHER_INVITE, RESULT, SETUP, SUBJECT, cookie, rows};

#[tokio::test]
async fn setup_commits_the_first_admin_passkey_link_session_and_receipt() {
    let world = Fixture::empty().await;
    let mut setup = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let request = setup.request().id();
    let result = world.result(&setup);
    let options = world.stage(&mut setup, &result);
    assert_eq!(world.stage(&mut setup, &result), options);
    assert_eq!(
        options["publicKey"]["authenticatorSelection"]["residentKey"],
        "required"
    );
    assert_eq!(world.counts().await, (0, 0, 0, 0));
    assert!(world.has_code(SETUP).await);

    let passkey = register(&options, &world.host.public_url, 6);
    let completed = world.complete(&mut setup, &passkey).await.unwrap();
    assert_eq!(completed.acknowledgement(), (request, RESULT));
    let headers = cookie(&completed.into_set_cookie());
    let session = checked_session(&world.host, &headers)
        .await
        .unwrap()
        .unwrap();
    let local = stored_passkey(&world.host.pool, &[6; 16])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(session.profile_id, local.profile);
    assert!(
        !session.recent(),
        "provider time is not direct Workshop proof"
    );
    let tuple = Query::select()
        .columns(["id", "registration_id", "issuer", "subject", "profile_id"])
        .from("hosted_identity_links")
        .take();
    let (id, registration, issuer, subject, profile): (Uuid, Uuid, String, Uuid, Uuid) =
        query_pool!(&world.host.pool, tuple, query_as_with, fetch_one).unwrap();
    assert_eq!(profile, local.profile);
    assert_eq!(registration, Uuid::from_u128(2));
    assert_eq!(issuer, "https://identity.invalid/");
    assert_eq!(subject, SUBJECT);
    assert_eq!(
        session.way,
        Way::Hosted {
            registration,
            link: id
        }
    );
    let caller = authorize(&world.host, &headers, Target::Profile)
        .await
        .unwrap();
    assert_eq!(caller, crate::ForwardedIdentity::Admin(local.profile));
    assert_eq!(
        world.state(&setup).await,
        ("completed".into(), Some(RESULT.0))
    );
    assert_eq!(world.counts().await, (1, 1, 1, 1));
    assert_eq!(rows(&world.host.pool, "join_codes").await, 0);
    assert!(matches!(
        world.complete(&mut setup, &passkey).await,
        Err(EnrollmentError::Approval(ApprovalError::Ended))
    ));
    let remove = Query::delete().from_table("profiles").take();
    query_pool!(&world.host.pool, remove, query_with, execute).unwrap();
    assert!(!profiles::setup_due(&world.host.pool).await.unwrap());
}

#[tokio::test]
async fn invitation_creates_a_separate_user_even_if_the_display_name_matches_the_admin() {
    let world = Fixture::with_invite().await;
    let mut join = world.signup(EnrollmentPurpose::Join, INVITE).await.unwrap();
    let result = world.result(&join);
    let options = world.stage(&mut join, &result);
    let passkey = register(&options, &world.host.public_url, 6);
    let completed = world.complete(&mut join, &passkey).await.unwrap();
    let headers = cookie(&completed.into_set_cookie());
    let local = stored_passkey(&world.host.pool, &[6; 16])
        .await
        .unwrap()
        .unwrap();
    assert_ne!(local.profile, ADMIN);
    let caller = authorize(&world.host, &headers, Target::Profile)
        .await
        .unwrap();
    assert_eq!(caller, crate::ForwardedIdentity::User(local.profile));
    let names = Query::select().column("name").from("profiles").take();
    let names: Vec<String> =
        query_pool!(&world.host.pool, names, query_scalar_with, fetch_all).unwrap();
    assert_eq!(names, [NAME, NAME]);
    assert_eq!(world.counts().await, (2, 1, 1, 1));
    assert_eq!(rows(&world.host.pool, "join_codes").await, 0);
}

#[tokio::test]
async fn signup_codes_are_not_interchangeable_with_other_purposes_or_recovery() {
    let empty = Fixture::empty().await;
    assert!(matches!(
        empty.signup(EnrollmentPurpose::Join, SETUP).await,
        Err(EnrollmentError::CodeGone)
    ));
    let world = Fixture::with_invite().await;
    world
        .save_code(
            SETUP,
            "admin_recovery",
            None,
            Some(Utc::now() + Duration::hours(1)),
        )
        .await;
    for (purpose, code) in [
        (EnrollmentPurpose::Setup, INVITE),
        (EnrollmentPurpose::Setup, SETUP),
        (EnrollmentPurpose::Join, SETUP),
    ] {
        assert!(matches!(
            world.signup(purpose, code).await,
            Err(EnrollmentError::CodeGone)
        ));
    }
    assert_eq!(rows(&world.host.pool, "hosted_approval_outcomes").await, 0);
    assert!(world.has_code(SETUP).await);
    assert!(world.has_code(INVITE).await);
}

#[tokio::test]
async fn broker_evidence_and_passkey_challenge_belong_to_the_exact_request_browser_and_tab() {
    let world = Fixture::empty().await;
    let mut setup = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let mut other = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let result = world.result(&setup);
    let wrong_purpose = world.signed(setup.request(), ApprovalPurpose::Join, SUBJECT, RESULT);
    for wrong in [&world.result(&other), &wrong_purpose] {
        assert!(matches!(
            setup.accept_approval(&world.host, wrong, &world.browser, &world.tab),
            Err(EnrollmentError::Approval(ApprovalError::RequestMismatch))
        ));
    }
    let other_browser = BrowserProof::from_bytes([41; 32]);
    let other_tab = TabProof::from_bytes([42; 32]);
    let wrong_proofs = [(&other_browser, &world.tab), (&world.browser, &other_tab)];
    for (browser, tab) in wrong_proofs {
        assert!(matches!(
            setup.accept_approval(&world.host, &result, browser, tab),
            Err(EnrollmentError::Approval(ApprovalError::BrowserMismatch))
        ));
    }
    let wrong_result = world.result(&other);
    let wrong_options = world.stage(&mut other, &wrong_result);
    let wrong_passkey = register(&wrong_options, &world.host.public_url, 7);
    assert!(matches!(
        world.complete(&mut setup, &wrong_passkey).await,
        Err(EnrollmentError::ApprovalRequired)
    ));
    let options = world.stage(&mut setup, &result);
    let correct_passkey = register(&options, &world.host.public_url, 6);
    for (browser, tab) in wrong_proofs {
        assert!(matches!(
            setup
                .complete(
                    &world.host,
                    &correct_passkey,
                    browser,
                    tab,
                    &HeaderMap::new()
                )
                .await,
            Err(EnrollmentError::Approval(ApprovalError::BrowserMismatch))
        ));
    }
    assert!(matches!(
        world.complete(&mut setup, &wrong_passkey).await,
        Err(EnrollmentError::PasskeyRejected(
            WebauthnError::MismatchedChallenge
        ))
    ));
    assert_eq!(world.counts().await, (0, 0, 0, 0));
    assert!(world.has_code(SETUP).await);
}

#[tokio::test]
async fn cancelling_after_approval_does_not_use_the_setup_code() {
    let world = Fixture::empty().await;
    let mut setup = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let result = world.result(&setup);
    let options = world.stage(&mut setup, &result);
    let passkey = register(&options, &world.host.public_url, 6);
    setup
        .cancel(&world.host, &world.browser, &world.tab)
        .await
        .unwrap();
    assert!(matches!(
        world.complete(&mut setup, &passkey).await,
        Err(EnrollmentError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(world.state(&setup).await, ("cancelled".into(), None));
    assert_eq!(world.counts().await, (0, 0, 0, 0));
    assert!(world.has_code(SETUP).await);
}

#[tokio::test]
async fn rotating_setup_invalidates_even_an_approved_ceremony_with_a_valid_passkey() {
    let world = Fixture::empty().await;
    let mut setup = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let result = world.result(&setup);
    let options = world.stage(&mut setup, &result);
    let passkey = register(&options, &world.host.public_url, 6);
    let replacement = profiles::setup_code(&world.host.pool)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        world.complete(&mut setup, &passkey).await,
        Err(EnrollmentError::CodeGone)
    ));
    assert_eq!(world.counts().await, (0, 0, 0, 0));
    assert!(world.has_code(&replacement).await);
}

#[tokio::test]
async fn closing_an_invite_after_approval_blocks_enrollment() {
    let world = Fixture::with_invite().await;
    world.invite(OTHER_INVITE).await;
    for code in [INVITE, OTHER_INVITE] {
        let mut join = world.signup(EnrollmentPurpose::Join, code).await.unwrap();
        let result = world.result(&join);
        let options = world.stage(&mut join, &result);
        let passkey = register(&options, &world.host.public_url, 6);
        if code == INVITE {
            world.expire_code(code).await;
        } else {
            let delete = Query::delete()
                .from_table("join_codes")
                .and_where(Expr::col("id").eq(join.code.id()))
                .take();
            query_pool!(&world.host.pool, delete, query_with, execute).unwrap();
        }
        assert!(matches!(
            world.complete(&mut join, &passkey).await,
            Err(EnrollmentError::CodeGone)
        ));
    }
    assert_eq!(world.counts().await, (1, 0, 0, 0));
}

#[tokio::test]
async fn redemption_rechecks_the_inviter_after_a_concurrent_demotion() {
    let world = Fixture::with_invite().await;
    let mut join = world.signup(EnrollmentPurpose::Join, INVITE).await.unwrap();
    let result = world.result(&join);
    let options = world.stage(&mut join, &result);
    let passkey = register(&options, &world.host.public_url, 6);
    let mut revoke = world.host.pool.begin().await.unwrap();
    let demotion = Query::update()
        .table("profiles")
        .value("workshop_role", "user")
        .and_where(Expr::col("id").eq(ADMIN))
        .take();
    query_tx!(&mut revoke, demotion, query_with, execute).unwrap();
    let completion = world.complete(&mut join, &passkey);
    tokio::pin!(completion);
    if let Transaction::Postgres(db) = &mut revoke {
        let pid: i32 = sqlx::query_scalar("select pg_backend_pid()")
            .fetch_one(&mut **db)
            .await
            .unwrap();
        let pool = world.host.pool.postgres().unwrap();
        tokio::select! {
            _ = &mut completion => panic!("redemption overtook the locked inviter grant"),
            observed = wait_for_block(pool, pid) => observed.unwrap(),
        }
    }
    revoke.commit().await.unwrap();
    assert!(matches!(completion.await, Err(EnrollmentError::CodeGone)));
    assert_eq!(
        rows(&world.host.pool, "join_codes").await,
        1,
        "the authorization check, not deletion, refused the invite"
    );
    assert_eq!(world.counts().await, (1, 0, 0, 0));
}

#[tokio::test]
async fn two_ceremonies_cannot_both_consume_the_single_setup_code() {
    let world = Fixture::empty().await;
    let mut first = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let mut second = world.signup(EnrollmentPurpose::Setup, SETUP).await.unwrap();
    let first_result = world.result(&first);
    let second_result = world.signed(
        second.request(),
        ApprovalPurpose::Setup,
        Uuid::from_u128(202),
        ResultId(Uuid::from_u128(302)),
    );
    let a = register(
        &world.stage(&mut first, &first_result),
        &world.host.public_url,
        6,
    );
    let b = register(
        &world.stage(&mut second, &second_result),
        &world.host.public_url,
        7,
    );
    let outcomes = tokio::join!(
        world.complete(&mut first, &a),
        world.complete(&mut second, &b)
    );
    assert!(matches!(
        outcomes,
        (Ok(_), Err(EnrollmentError::CodeGone)) | (Err(EnrollmentError::CodeGone), Ok(_))
    ));
    assert_eq!(world.counts().await, (1, 1, 1, 1));
}

#[tokio::test]
async fn a_second_invite_for_the_same_hosted_account_cannot_create_or_link_a_profile() {
    let world = Fixture::with_invite().await;
    world.invite(OTHER_INVITE).await;
    let mut first = world.signup(EnrollmentPurpose::Join, INVITE).await.unwrap();
    let mut second = world
        .signup(EnrollmentPurpose::Join, OTHER_INVITE)
        .await
        .unwrap();
    let first_result = world.result(&first);
    let second_result = world.signed(
        second.request(),
        ApprovalPurpose::Join,
        SUBJECT,
        ResultId(Uuid::from_u128(302)),
    );
    let a = register(
        &world.stage(&mut first, &first_result),
        &world.host.public_url,
        6,
    );
    let b = register(
        &world.stage(&mut second, &second_result),
        &world.host.public_url,
        7,
    );
    let outcomes = tokio::join!(
        world.complete(&mut first, &a),
        world.complete(&mut second, &b)
    );
    let unused = match outcomes {
        (Ok(_), Err(EnrollmentError::AlreadyLinked)) => OTHER_INVITE,
        (Err(EnrollmentError::AlreadyLinked), Ok(_)) => INVITE,
        _ => panic!("exactly one enrollment may link this account"),
    };
    assert!(world.has_code(unused).await);
    assert_eq!(world.counts().await, (2, 1, 1, 1));
}
