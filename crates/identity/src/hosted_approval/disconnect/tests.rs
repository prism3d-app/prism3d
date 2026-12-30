use chrono::{Duration, Utc};
use prism3d_host_db::{Pool, query_pool};

use super::*;
use crate::browser_sessions::Mode;
use crate::hosted_approval::linking::{LinkApproval, tests::passkey};
use crate::hosted_approval::server_time;
use crate::hosted_approval::tests::broker::ProviderEvidence;
use crate::hosted_approval::workshop::tests::fixture::{Fixture, HOME_PROFILE, cookie, rows};
use crate::hosted_approval::workshop::{CompletionError, ReturningApproval};
use crate::sign_in::checked_session;

async fn hosted(world: &mut Fixture, club: bool, provider: ProviderEvidence) -> (Uuid, HeaderMap) {
    let (mut op, reply) = world.returning(club, provider, Mode::Personal).await;
    let host = if club { &world.club } else { &world.home };
    let signed_in = op
        .complete(host, &reply, &world.browser, &world.tab, &HeaderMap::new())
        .await
        .unwrap();
    let headers = cookie(&signed_in.into_set_cookie());
    let session = checked_session(host, &headers).await.unwrap().unwrap();
    let Way::Hosted { link, .. } = session.way else {
        panic!("expected the hosted credential");
    };
    (link, headers)
}

async fn disconnected_count(pool: &Pool) -> i64 {
    let select = Query::select()
        .expr(sea_query::Func::count(Expr::val(1)))
        .from("browser_sessions")
        .and_where(Expr::col("revoked_at").is_not_null())
        .take();
    query_pool!(pool, select, query_scalar_with, fetch_one).unwrap()
}

#[tokio::test]
async fn an_offline_disconnect_ends_only_browsers_using_that_link_in_this_workshop() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    f.link_github().await;
    let (google, first) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let (same_google, second) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let (_, github) = hosted(&mut f, false, ProviderEvidence::GitHub).await;
    let (_, club) = hosted(&mut f, true, ProviderEvidence::Google).await;
    assert_eq!(google, same_google);
    let local = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut offline_host = f.home.clone();
    offline_host.hosted_approvals = None;
    assert_eq!(
        disconnect(&offline_host, &local, google)
            .await
            .unwrap()
            .ended_browsers,
        2
    );
    for removed in [&first, &second] {
        assert!(checked_session(&f.home, removed).await.unwrap().is_none());
    }
    for (host, unrelated) in [(&f.home, &github), (&f.home, &local), (&f.club, &club)] {
        assert!(checked_session(host, unrelated).await.unwrap().is_some());
    }
    assert_eq!(disconnected_count(&f.home.pool).await, 2);
    assert_eq!(disconnected_count(&f.club.pool).await, 0);
    assert_eq!(rows(&f.home.pool, "profiles").await, 1);
    assert_eq!(rows(&f.home.pool, "passkeys").await, 1);
}

#[tokio::test]
async fn proof_of_the_alternative_local_method_is_required_and_foreign_links_are_hidden() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    let (link, online) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let owner = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let shared = passkey(&f.home, HOME_PROFILE, Mode::Shared, Duration::zero()).await;
    let stale = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::minutes(6)).await;
    for caller in [&online, &shared, &stale] {
        assert!(matches!(
            disconnect(&f.home, caller, link).await,
            Err(DisconnectError::Proof(LinkError::LocalProof))
        ));
    }
    f.sign_in_another_profile().await;
    let foreign = passkey(
        &f.home,
        crate::hosted_approval::workshop::tests::fixture::OTHER_PROFILE,
        Mode::Personal,
        Duration::zero(),
    )
    .await;
    assert!(matches!(
        disconnect(&f.home, &foreign, link).await,
        Err(DisconnectError::Missing)
    ));
    assert!(matches!(
        disconnect(&f.home, &owner, Uuid::new_v4()).await,
        Err(DisconnectError::Missing)
    ));
    assert_eq!(rows(&f.home.pool, "hosted_link_cutoffs").await, 0);
    assert!(checked_session(&f.home, &online).await.unwrap().is_some());
}

#[tokio::test]
async fn a_pending_approval_remains_invalid_after_the_same_identity_relinks() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    let (link, old_session) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let owner = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut waiting = ReturningApproval::start_at(
        &f.home,
        Mode::Shared,
        &f.browser,
        &f.tab,
        Utc::now() - Duration::seconds(8),
    )
    .await
    .unwrap();
    f.confirm(waiting.request(), ProviderEvidence::Google);
    let old_reply = waiting
        .poll(&f.home)
        .unwrap()
        .retrieve(&f.transport())
        .await
        .unwrap()
        .unwrap();
    disconnect(&f.home, &owner, link).await.unwrap();

    let refuse = waiting
        .complete(&f.home, &old_reply, &f.browser, &f.tab, &HeaderMap::new())
        .await;
    assert!(matches!(refuse, Err(CompletionError::Denied)));

    // Move the recorded cutoff between the two intents without sleeping
    // through a wall clock second. The old intent predates this cutoff.
    let cutoff = Query::update()
        .table("hosted_link_cutoffs")
        .value("revoked_at", Utc::now() - Duration::seconds(3))
        .take();
    query_pool!(&f.home.pool, cutoff, query_with, execute).unwrap();
    let mut relink = LinkApproval::start(&f.home, &owner, &f.browser, &f.tab)
        .await
        .unwrap();
    f.confirm(relink.request(), ProviderEvidence::Google);
    let fresh = relink
        .poll(&f.home, &f.browser, &f.tab)
        .unwrap()
        .retrieve(&f.transport())
        .await
        .unwrap()
        .unwrap();
    assert_ne!(
        relink
            .complete(&f.home, &owner, &fresh, &f.browser, &f.tab)
            .await
            .unwrap()
            .link,
        link
    );
    assert!(matches!(
        waiting
            .complete(&f.home, &old_reply, &f.browser, &f.tab, &HeaderMap::new())
            .await,
        Err(CompletionError::Denied)
    ));
    assert!(
        checked_session(&f.home, &old_session)
            .await
            .unwrap()
            .is_none()
    );
    let (_, newly_signed_in) = hosted(&mut f, false, ProviderEvidence::Google).await;
    assert!(
        checked_session(&f.home, &newly_signed_in)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn a_pre_disconnect_link_intent_cannot_recreate_the_removed_credential() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    let (link, _) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let local = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let mut pending = LinkApproval::start(&f.home, &local, &f.browser, &f.tab)
        .await
        .unwrap();
    let reply = f.direct_result(
        pending.request(),
        server_time(Utc::now()),
        ProviderEvidence::Google,
    );
    disconnect(&f.home, &local, link).await.unwrap();
    assert!(matches!(
        pending
            .complete(&f.home, &local, &reply, &f.browser, &f.tab)
            .await,
        Err(LinkError::Conflict)
    ));
    assert_eq!(rows(&f.home.pool, "hosted_identity_links").await, 0);
}

#[tokio::test]
async fn a_second_disconnect_cannot_claim_an_already_removed_link() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    let (link, _) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let local = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let (first, second) = tokio::join!(
        disconnect(&f.home, &local, link),
        disconnect(&f.home, &local, link)
    );
    assert_ne!(first.is_ok(), second.is_ok());
    assert!(
        [first, second]
            .iter()
            .any(|result| matches!(result, Err(DisconnectError::Missing)))
    );
    assert_eq!(rows(&f.home.pool, "hosted_link_cutoffs").await, 1);
}

#[tokio::test]
async fn no_hosted_cookie_survives_a_concurrent_sign_in_and_disconnect() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    let (link, old) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let local = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let (mut pending, reply) = f
        .returning(false, ProviderEvidence::Google, Mode::Personal)
        .await;
    let headers = HeaderMap::new();
    let (disconnected, returned) = tokio::join!(
        disconnect(&f.home, &local, link),
        pending.complete(&f.home, &reply, &f.browser, &f.tab, &headers),
    );
    let disconnected = disconnected.unwrap();
    match returned {
        Ok(returned) => {
            assert_eq!(disconnected.ended_browsers, 2);
            let new = cookie(&returned.into_set_cookie());
            assert!(checked_session(&f.home, &new).await.unwrap().is_none());
        }
        Err(CompletionError::Denied) => assert_eq!(disconnected.ended_browsers, 1),
        Err(error) => panic!("unexpected concurrent sign-in error: {error}"),
    }
    assert!(checked_session(&f.home, &old).await.unwrap().is_none());
    assert!(checked_session(&f.home, &local).await.unwrap().is_some());
}

#[tokio::test]
async fn a_failed_link_delete_rolls_back_the_browser_revocations_and_cutoff() {
    let mut f = Fixture::start().await;
    f.link_google().await;
    let (link, signed_in) = hosted(&mut f, false, ProviderEvidence::Google).await;
    let local = passkey(&f.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let pool = &f.home.pool;
    match pool {
        Pool::Sqlite(db) => sqlx::query(
            "create table fixture_link_hold (id blob references hosted_identity_links(id) on delete restrict)",
        ).execute(db).await.unwrap().rows_affected(),
        Pool::Postgres(db) => sqlx::query(
            "create table fixture_link_hold (id uuid references hosted_identity_links(id) on delete restrict)",
        ).execute(db).await.unwrap().rows_affected(),
    };
    let hold = Query::insert()
        .into_table("fixture_link_hold")
        .columns(["id"])
        .values_panic([link.into()])
        .take();
    query_pool!(pool, hold, query_with, execute).unwrap();
    assert!(matches!(
        disconnect(&f.home, &local, link).await,
        Err(DisconnectError::Database(_))
    ));
    assert_eq!(rows(pool, "hosted_link_cutoffs").await, 0);
    assert_eq!(disconnected_count(pool).await, 0);
    assert!(
        checked_session(&f.home, &signed_in)
            .await
            .unwrap()
            .is_some()
    );
}
