use chrono::{Duration, Utc};
use prism3d_host_db::query_pool;
use sea_query::{Expr, ExprTrait, Query};
use serde_json::json;

use super::*;
use crate::browser_sessions::{self, Proof, installation_id};
use crate::hosted_approval::tests::broker::ProviderEvidence;
use crate::hosted_approval::workshop::tests::fixture::{
    Fixture, HOME_PROFILE, OTHER_PROFILE, cookie, rows, state,
};
use crate::sign_in::checked_session;

pub(in crate::hosted_approval) async fn passkey(
    host: &Host,
    profile: Uuid,
    mode: Mode,
    age: Duration,
) -> HeaderMap {
    let key = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("passkeys")
        .columns(["id", "profile_id", "credential_id", "credential", "label"])
        .values_panic([
            key.into(),
            profile.into(),
            key.as_bytes().to_vec().into(),
            json!({}).into(),
            "Fixture authenticator".into(),
        ])
        .take();
    query_pool!(&host.pool, insert, query_with, execute).unwrap();
    let mut tx = host.pool.begin().await.unwrap();
    let now = Utc::now();
    let session = browser_sessions::issue(
        &mut tx,
        Proof {
            installation_id: installation_id(&host.session_key),
            profile_id: profile,
            access_version: 0,
            way: Way::Passkey(key),
            direct_proof_at: Some(now - age),
        },
        mode,
        now,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    cookie(&crate::cookie_headers::set_session(
        &session,
        &host.public_url,
    ))
}

async fn start(fixture: &Fixture, host: &Host, headers: &HeaderMap) -> LinkApproval {
    LinkApproval::start(host, headers, &fixture.browser, &fixture.tab)
        .await
        .unwrap()
}

async fn approved(fixture: &Fixture, host: &Host, op: &LinkApproval) -> RetrievedApproval {
    fixture.confirm(op.request(), ProviderEvidence::Google);
    op.poll(host, &fixture.browser, &fixture.tab)
        .unwrap()
        .retrieve(&fixture.transport())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn the_same_online_account_links_only_to_each_workshops_existing_profile() {
    let mut f = Fixture::start().await;
    let home = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let club = passkey(&f.club, OTHER_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut home_link = start(&f, &f.home, &home).await;
    let mut club_link = start(&f, &f.club, &club).await;
    assert_eq!(home_link.request().purpose(), ApprovalPurpose::Link);
    let home_reply = approved(&f, &f.home, &home_link).await;
    let club_reply = approved(&f, &f.club, &club_link).await;
    assert!(matches!(
        club_link
            .complete(&f.club, &club, &home_reply, &f.browser, &f.tab)
            .await,
        Err(LinkError::Approval(ApprovalError::Unverified(_)))
    ));
    let home_result = home_link
        .complete(&f.home, &home, &home_reply, &f.browser, &f.tab)
        .await
        .unwrap();
    let club_result = club_link
        .complete(&f.club, &club, &club_reply, &f.browser, &f.tab)
        .await
        .unwrap();
    assert_ne!(home_result.link, club_result.link);
    for host in [&f.home, &f.club] {
        assert_eq!(rows(&host.pool, "profiles").await, 1);
        assert_eq!(
            rows(&host.pool, "browser_sessions").await,
            1,
            "linking does not issue a cookie"
        );
        assert_eq!(rows(&host.pool, "hosted_identity_links").await, 1);
    }
    for (club, profile) in [(false, HOME_PROFILE), (true, OTHER_PROFILE)] {
        let (mut returning, reply) = f
            .returning(club, ProviderEvidence::Google, Mode::Shared)
            .await;
        let host = if club { &f.club } else { &f.home };
        let issued = returning
            .complete(host, &reply, &f.browser, &f.tab, &HeaderMap::new())
            .await
            .unwrap();
        let headers = cookie(&issued.into_set_cookie());
        assert_eq!(
            checked_session(host, &headers)
                .await
                .unwrap()
                .unwrap()
                .profile_id,
            profile
        );
    }
}

#[tokio::test]
async fn an_unremembered_or_stale_local_proof_cannot_start_a_link() {
    let f = Fixture::start().await;
    let shared = passkey(&f.home, HOME_PROFILE, Mode::Shared, Duration::zero()).await;
    let old = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::minutes(6)).await;
    for headers in [&HeaderMap::new(), &shared, &old] {
        assert!(matches!(
            LinkApproval::start(&f.home, headers, &f.browser, &f.tab).await,
            Err(LinkError::LocalProof)
        ));
    }
    assert_eq!(rows(&f.home.pool, "hosted_approval_outcomes").await, 0);
}

#[tokio::test]
async fn broker_confirmation_cannot_link_from_a_different_session_or_tab() {
    let f = Fixture::start().await;
    let owner = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let new_browser = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut op = start(&f, &f.home, &owner).await;
    let reply = approved(&f, &f.home, &op).await;
    let other_tab = TabProof::from_bytes([99; 32]);
    assert!(matches!(
        op.complete(&f.home, &owner, &reply, &f.browser, &other_tab)
            .await,
        Err(LinkError::Approval(ApprovalError::BrowserMismatch))
    ));
    assert!(matches!(
        op.complete(&f.home, &new_browser, &reply, &f.browser, &f.tab)
            .await,
        Err(LinkError::LocalProof)
    ));
    assert_eq!(rows(&f.home.pool, "hosted_identity_links").await, 0);
    assert_eq!(state(&f.home.pool, op.request().id()).await, "pending");
}

#[tokio::test]
async fn cancellation_remains_terminal_after_a_signed_result_was_retrieved() {
    let f = Fixture::start().await;
    let owner = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut op = start(&f, &f.home, &owner).await;
    let reply = approved(&f, &f.home, &op).await;
    op.cancel(&f.home, &f.browser, &f.tab).await.unwrap();
    assert!(matches!(
        op.complete(&f.home, &owner, &reply, &f.browser, &f.tab)
            .await,
        Err(LinkError::Approval(ApprovalError::Ended))
    ));
    assert_eq!(state(&f.home.pool, op.request().id()).await, "cancelled");
    assert_eq!(rows(&f.home.pool, "hosted_identity_links").await, 0);
}

#[tokio::test]
async fn independent_members_cannot_claim_the_same_subject_in_one_workshop() {
    let f = Fixture::start().await;
    let bootstrap = Query::insert()
        .into_table("profiles")
        .columns(["id", "name", "workshop_role"])
        .values_panic([
            OTHER_PROFILE.into(),
            "Existing member".into(),
            "user".into(),
        ])
        .take();
    query_pool!(&f.home.pool, bootstrap, query_with, execute).unwrap();
    let first = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let second = passkey(&f.home, OTHER_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut a = start(&f, &f.home, &first).await;
    let mut b = start(&f, &f.home, &second).await;
    let ra = approved(&f, &f.home, &a).await;
    let rb = approved(&f, &f.home, &b).await;
    let (one, two) = tokio::join!(
        a.complete(&f.home, &first, &ra, &f.browser, &f.tab),
        b.complete(&f.home, &second, &rb, &f.browser, &f.tab),
    );
    assert_ne!(one.is_ok(), two.is_ok());
    assert!(
        [&one, &two]
            .into_iter()
            .any(|result| matches!(result, Err(LinkError::Conflict)))
    );
    assert_eq!(rows(&f.home.pool, "hosted_identity_links").await, 1);
    assert_eq!(rows(&f.home.pool, "profiles").await, 2);
    assert_eq!(rows(&f.home.pool, "browser_sessions").await, 2);
}

#[tokio::test]
async fn the_operation_never_outlives_local_freshness() {
    let f = Fixture::start().await;
    let owner = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::minutes(4)).await;
    let deadline = server_time(Utc::now() + Duration::minutes(1));
    let op = start(&f, &f.home, &owner).await;
    assert!(op.request().expires_at() <= deadline);
}

#[tokio::test]
async fn deleting_the_initiating_passkey_after_confirmation_refuses_the_link() {
    let f = Fixture::start().await;
    let owner = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut op = start(&f, &f.home, &owner).await;
    let reply = approved(&f, &f.home, &op).await;
    let remove = Query::delete()
        .from_table("passkeys")
        .and_where(Expr::col("profile_id").eq(HOME_PROFILE))
        .take();
    query_pool!(&f.home.pool, remove, query_with, execute).unwrap();
    assert!(matches!(
        op.complete(&f.home, &owner, &reply, &f.browser, &f.tab)
            .await,
        Err(LinkError::LocalProof)
    ));
    assert_eq!(rows(&f.home.pool, "hosted_identity_links").await, 0);
}
