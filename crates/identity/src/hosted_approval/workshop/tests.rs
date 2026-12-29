mod fixture;

use chrono::Duration;
use prism3d_host_db::query_pool;
use sea_query::{Expr, ExprTrait, Query};

use super::*;
use crate::hosted_approval::tests::broker::{ProviderEvidence, time};
use crate::sign_in::{Target, authorize, checked_session};
use fixture::{Fixture, HOME_PROFILE, OTHER_PROFILE};

#[tokio::test]
async fn both_workshops_keep_their_own_profile_and_role_for_the_same_provider_account() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut home, approved_home) = world
        .returning(false, ProviderEvidence::Google, Mode::Personal)
        .await;
    let (mut club, approved_club) = world
        .returning(true, ProviderEvidence::Google, Mode::Shared)
        .await;
    let crossed = club
        .complete(
            &world.club,
            &approved_home,
            &world.browser,
            &world.tab,
            &HeaderMap::new(),
        )
        .await;
    assert!(matches!(
        crossed,
        Err(CompletionError::Approval(ApprovalError::Unverified(_)))
    ));
    assert_eq!(fixture::rows(&world.club.pool, "browser_sessions").await, 0);

    for (op, reply, host, profile, role, personal) in [
        (
            &mut home,
            &approved_home,
            &world.home,
            HOME_PROFILE,
            "admin",
            true,
        ),
        (
            &mut club,
            &approved_club,
            &world.club,
            OTHER_PROFILE,
            "user",
            false,
        ),
    ] {
        let signed_in = op
            .complete(host, reply, &world.browser, &world.tab, &HeaderMap::new())
            .await
            .unwrap();
        assert_eq!(signed_in.acknowledgement().0, op.request().id());
        let cookie = signed_in.into_set_cookie();
        assert!(cookie.contains("HttpOnly; SameSite=Lax; Path=/"));
        assert!(cookie.contains("; Secure"));
        assert_eq!(cookie.contains("Max-Age="), personal);
        let headers = fixture::cookie(&cookie);
        let session = checked_session(host, &headers).await.unwrap().unwrap();
        assert_eq!(session.profile_id, profile);
        assert!(!session.recent());
        let caller = authorize(host, &headers, Target::Profile).await.unwrap();
        assert_eq!(caller.headers()["x-prism3d-role"], role);
        assert_eq!(fixture::rows(&host.pool, "profiles").await, 1);
        assert_eq!(
            fixture::rows(&host.pool, "hosted_approval_outcomes").await,
            1
        );
        let mut disabled = host.clone();
        disabled.hosted_approvals = None;
        assert!(
            checked_session(&disabled, &headers)
                .await
                .unwrap()
                .is_none()
        );
    }
}

#[tokio::test]
async fn refused_before_commit_for_other_browser_tab_missing_link_or_suspension() {
    let mut world = Fixture::start().await;
    let (mut op, result) = world
        .returning(false, ProviderEvidence::GitHub, Mode::Shared)
        .await;
    let other_browser = BrowserProof::from_bytes([16; 32]);
    let other_tab = TabProof::from_bytes([17; 32]);
    for (browser, tab) in [(&other_browser, &world.tab), (&world.browser, &other_tab)] {
        assert!(matches!(
            op.complete(&world.home, &result, browser, tab, &HeaderMap::new())
                .await,
            Err(CompletionError::Approval(ApprovalError::BrowserMismatch))
        ));
    }
    assert!(matches!(
        world.complete(&mut op, &result).await,
        Err(CompletionError::Denied)
    ));
    world.link_github().await;
    let suspended = Query::update()
        .table("profiles")
        .value("suspended", true)
        .and_where(Expr::col("id").eq(HOME_PROFILE))
        .take();
    query_pool!(&world.home.pool, suspended, query_with, execute).unwrap();
    assert!(matches!(
        world.complete(&mut op, &result).await,
        Err(CompletionError::Denied)
    ));
    assert_eq!(
        fixture::state(&world.home.pool, op.request().id()).await,
        "pending"
    );
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 0);
}

#[tokio::test]
async fn database_receipt_serializes_two_workers_and_a_last_attempt_cannot_issue_a_second_cookie() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut original, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let mut duplicate = world.duplicate(&original);
    let mut later = world.duplicate(&original);
    let (first, second) = tokio::join!(
        world.complete(&mut original, &result),
        world.complete(&mut duplicate, &result)
    );
    let results = [first, second];
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(
        results
            .iter()
            .any(|result| matches!(result, Err(CompletionError::Approval(ApprovalError::Ended))))
    );
    assert!(matches!(
        world.complete(&mut later, &result).await,
        Err(CompletionError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 1);
    assert_eq!(
        fixture::rows(&world.home.pool, "hosted_approval_outcomes").await,
        1
    );
}

#[tokio::test]
async fn local_cancellation_is_terminal_even_for_a_result_that_was_already_polled() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut original, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let mut received = world.duplicate(&original);
    original
        .cancel(&world.home, &world.browser, &world.tab)
        .await
        .unwrap();
    assert!(matches!(
        world.complete(&mut received, &result).await,
        Err(CompletionError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 0);
    assert_eq!(
        fixture::rows(&world.home.pool, "hosted_approval_outcomes").await,
        1
    );
}

#[tokio::test]
async fn concurrent_cancel_and_completion_commit_only_one_outcome() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut pending, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let mut cancel = world.duplicate(&pending);
    let (completed, cancelled) = tokio::join!(
        world.complete(&mut pending, &result),
        cancel.cancel(&world.home, &world.browser, &world.tab),
    );
    assert_ne!(completed.is_ok(), cancelled.is_ok());
    let expected = if completed.is_ok() {
        "completed"
    } else {
        "cancelled"
    };
    assert_eq!(
        fixture::state(&world.home.pool, pending.request().id()).await,
        expected
    );
    assert_eq!(
        fixture::rows(&world.home.pool, "browser_sessions").await,
        i64::from(completed.is_ok())
    );
}

#[tokio::test]
async fn the_durable_intent_does_not_allow_a_worker_to_upgrade_browser_mode() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut original, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let mut altered = world.duplicate(&original);
    altered.mode = Mode::Personal;
    assert!(matches!(
        world.complete(&mut altered, &result).await,
        Err(CompletionError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 0);
    assert!(world.complete(&mut original, &result).await.is_ok());
}

#[tokio::test]
async fn expired_local_request_or_authenticated_reply_does_not_issue_a_session() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let mut expired = ReturningApproval::start_at(
        &world.home,
        Mode::Shared,
        &world.browser,
        &world.tab,
        Utc::now() - Duration::minutes(6),
    )
    .await
    .unwrap();
    let (mut current, _) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let stale = world.direct_result(current.request(), time(1002), ProviderEvidence::Google);
    for op in [&mut current, &mut expired] {
        assert!(matches!(
            world.complete(op, &stale).await,
            Err(CompletionError::Approval(ApprovalError::Expired))
        ));
    }
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 0);
}

#[tokio::test]
async fn absent_registration_or_moved_origin_refuses_hosted_operations() {
    let mut world = Fixture::start().await;
    let (mut op, reply) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let mut moved = world.home.clone();
    moved.public_url = "https://new.invalid".into();
    assert!(matches!(
        op.complete(
            &moved,
            &reply,
            &world.browser,
            &world.tab,
            &HeaderMap::new()
        )
        .await,
        Err(CompletionError::NotConfigured)
    ));
    moved.public_url.clone_from(&world.home.public_url);
    moved.hosted_approvals = None;
    assert!(matches!(
        ReturningApproval::start(&moved, Mode::Shared, &world.browser, &world.tab).await,
        Err(CompletionError::NotConfigured)
    ));
}

#[tokio::test]
async fn removing_the_exact_hosted_link_ends_the_issued_session() {
    let mut world = Fixture::start().await;
    world.link_github().await;
    let (mut pending, reply) = world
        .returning(false, ProviderEvidence::GitHub, Mode::Shared)
        .await;
    let cookie = world
        .complete(&mut pending, &reply)
        .await
        .unwrap()
        .into_set_cookie();
    let headers = fixture::cookie(&cookie);
    assert!(
        checked_session(&world.home, &headers)
            .await
            .unwrap()
            .is_some()
    );
    let remove = Query::delete().from_table("hosted_identity_links").take();
    query_pool!(&world.home.pool, remove, query_with, execute).unwrap();
    assert!(
        checked_session(&world.home, &headers)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn a_failed_session_insert_leaves_the_result_retriable() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut op, reply) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    fixture::rename_session_table(&world.home.pool, true).await;
    assert!(matches!(
        world.complete(&mut op, &reply).await,
        Err(CompletionError::Issue(_))
    ));
    assert_eq!(
        fixture::state(&world.home.pool, op.request().id()).await,
        "pending"
    );
    fixture::rename_session_table(&world.home.pool, false).await;
    assert!(world.complete(&mut op, &reply).await.is_ok());
    assert_eq!(
        fixture::rows(&world.home.pool, "hosted_approval_outcomes").await,
        1
    );
}

#[tokio::test]
async fn another_local_profile_is_not_silently_signed_out_on_hosted_return() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut op, reply) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let first = world.sign_in_another_profile().await;
    assert!(matches!(
        op.complete(&world.home, &reply, &world.browser, &world.tab, &first)
            .await,
        Err(CompletionError::Denied)
    ));
    assert_eq!(
        checked_session(&world.home, &first)
            .await
            .unwrap()
            .unwrap()
            .profile_id,
        OTHER_PROFILE
    );
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 1);
}

#[tokio::test]
async fn the_same_result_identifier_cannot_materialize_two_cookies_even_on_different_requests() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let (mut one, first) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let (mut two, _) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let acknowledged = world
        .complete(&mut one, &first)
        .await
        .unwrap()
        .acknowledgement();
    let repeat = world.same_result_id(two.request(), acknowledged.1);
    assert!(matches!(
        world.complete(&mut two, &repeat).await,
        Err(CompletionError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(fixture::rows(&world.home.pool, "browser_sessions").await, 1);
}
